$ErrorActionPreference = 'Continue'
$log = $env:RUNNER_TEMP
$ps5 = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$ps7 = (Get-Command pwsh.exe).Source
$curl = "$env:SystemRoot\System32\curl.exe"
$env:PSModulePath_saved = $env:PSModulePath
function Step($t) { Write-Host "`n===== $t" -ForegroundColor Cyan }
function Run($exe, $cmd) {
  $m = $env:PSModulePath; $env:PSModulePath = $null
  try { & $exe -NoProfile -ExecutionPolicy Bypass -Command $cmd 2>&1 | ForEach-Object { "$_" } | Write-Host } finally { $env:PSModulePath = $m }
}
Step 'versions'
Write-Host "CheckCertificateRevocationList in 5.1:"; Run $ps5 '[Net.ServicePointManager]::CheckCertificateRevocationList'
& $curl --version | Write-Host
Run $ps5 '$PSVersionTable.PSVersion.ToString(); [Text.Encoding]::Default.WebName'
Run $ps7 '$PSVersionTable.PSVersion.ToString()'
Get-NetFirewallProfile | Select-Object Name, Enabled, DefaultOutboundAction | Out-String | Write-Host
netsh winhttp show proxy | Write-Host

Start-Process node -ArgumentList 'try/proxy.mjs', '7890', "$log\open.log" -WindowStyle Hidden
Start-Process node -ArgumentList 'try/proxy.mjs', '7891', "$log\login.log", 'us@er:p%w' -WindowStyle Hidden
Start-Sleep 3
$open = 'http://127.0.0.1:7890'
$login = 'http://us%40er:p%25w@127.0.0.1:7891'
$url = 'https://pots.sh/install.ps1'

Step 'no block, no env: irm -Proxy $env:https_proxy goes direct'
$env:https_proxy = $null
foreach ($p in $ps5, $ps7) { Run $p "(irm -Proxy `$env:https_proxy $url).Length" }
Write-Host "proxy log lines: $(@(Get-Content "$log\open.log" -ErrorAction SilentlyContinue).Count)"

Step 'block'
Set-NetFirewallProfile -All -Enabled True -DefaultOutboundAction Allow -DefaultInboundAction Allow
foreach ($program in $ps5, $ps7, $curl) { New-NetFirewallRule -DisplayName "try $program" -Direction Outbound -Program $program -Action Block | Out-Null }
New-NetFirewallRule -DisplayName 'try 80' -Direction Outbound -Protocol TCP -RemotePort 80 -Action Block | Out-Null
certutil -urlcache * delete | Select-Object -Last 1 | Write-Host
Get-ChildItem "$env:USERPROFILE\AppData\LocalLow\Microsoft\CryptnetUrlCache" -Recurse -File -ErrorAction SilentlyContinue | Remove-Item -Force

foreach ($p in $ps5, $ps7) {
  Step "$p, no env (must fail)"
  Run $p "`$ProgressPreference='SilentlyContinue'; (irm -TimeoutSec 20 $url).Length"
  foreach ($proxy in $open, $login) {
    $env:https_proxy = $proxy
    Step "$p, https_proxy=$proxy"
    Write-Host '-- irm URL'; Run $p "(irm -TimeoutSec 20 $url).Length"
    Write-Host '-- irm -Proxy $env:https_proxy URL'; Run $p "(irm -TimeoutSec 20 -Proxy `$env:https_proxy $url).Length"
    Write-Host '-- irm -Proxy -ProxyCredential'; Run $p "`$c = New-Object PSCredential 'us@er', (ConvertTo-SecureString 'p%w' -AsPlainText -Force); (irm -TimeoutSec 20 -Proxy `$env:https_proxy -ProxyCredential `$c $url).Length"
    Write-Host '-- curl.exe, revocation as it is'; Run $p "((curl.exe -fsSL $url) -join ""``n"").Length"
    Write-Host '-- curl.exe --ssl-revoke-best-effort'; Run $p "((curl.exe -fsSL --ssl-revoke-best-effort $url) -join ""``n"").Length"
    Write-Host '-- Invoke-WebRequest with a session that has the proxy and its login'; Run $p "`$ProgressPreference='SilentlyContinue'; `$u=[Uri]`$env:https_proxy; `$w=New-Object Net.WebProxy `$u; if (`$u.UserInfo) { `$n,`$k=`$u.UserInfo -split ':',2 | %{[Uri]::UnescapeDataString(`$_)}; `$w.Credentials=New-Object Net.NetworkCredential `$n,`$k }; `$s=New-Object Microsoft.PowerShell.Commands.WebRequestSession; `$s.Proxy=`$w; (Invoke-WebRequest -UseBasicParsing -TimeoutSec 20 -WebSession `$s https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt).RawContentLength"
    Write-Host '-- curl.exe --ssl-no-revoke'; Run $p "((curl.exe -fsSL --ssl-no-revoke $url) -join ""``n"").Length; (curl.exe -fsSL --ssl-no-revoke $url | Out-String).Length"
    $env:https_proxy = $null
  }
}
Step 'curl.exe reaches nothing directly (must fail)'
& $curl -fsSL -m 20 --ssl-no-revoke $url -o NUL; Write-Host "exit $LASTEXITCODE"
$env:https_proxy = $open; $env:no_proxy = 'pots.sh'
Write-Host '-- NO_PROXY=pots.sh (must fail, direct)'; & $curl -fsSL -m 20 --ssl-no-revoke $url -o NUL; Write-Host "exit $LASTEXITCODE"
$env:no_proxy = $null
Step 'a folder with letters outside the code page'
$dir = "$log\" + [char]0x5f20 + [char]0x4e09 + ' x'; New-Item -ItemType Directory $dir | Out-Null
Run $ps5 "& '$curl' -fsSL --ssl-no-revoke -o '$dir\full.txt' $url; `$LASTEXITCODE; Get-ChildItem '$dir' | Select-Object -Expand Length"
$env:https_proxy = $null
Step 'logs'
Get-Content "$log\open.log" | Write-Host; '--'; Get-Content "$log\login.log" | Write-Host
exit 0
