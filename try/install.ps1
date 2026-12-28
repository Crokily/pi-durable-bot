# The whole line in its own console (a person's window), with every program of the install kept from the network but the proxy.
param([string] $Shell, [string] $Line, [string] $Proxy, [string] $Name)
$ErrorActionPreference = 'Continue'
$env:POTS_NO_FACTS = '1'
$log = $env:RUNNER_TEMP
Write-Host "`n===== $Name`: $Line" -ForegroundColor Cyan
$home2 = "$env:USERPROFILE\.pots"
if (Test-Path $home2) { Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$home2*" } | Stop-Process -Force; Start-Sleep 2; Remove-Item -Recurse -Force $home2 }
if (-not (Get-NetFirewallRule -DisplayName 'try pots node' -ErrorAction SilentlyContinue)) { New-NetFirewallRule -DisplayName 'try pots node' -Direction Outbound -Program "$home2\node\node.exe" -Action Block | Out-Null }
Clear-Content "$log\open.log", "$log\login.log" -ErrorAction SilentlyContinue
$env:Path = (($env:Path -split ';') | Where-Object { $_ -and -not (Test-Path (Join-Path $_ 'node.exe')) }) -join ';'
$env:https_proxy = $Proxy
$said = "$log\$Name.txt"
$script = "$log\$Name.ps1"
Set-Content $script "Start-Transcript '$said' | Out-Null`r`nWrite-Host ""stdin redirected: `$([Console]::IsInputRedirected)""`r`n$Line`r`nWrite-Host ""DefaultWebProxy type after: `$([Net.WebRequest]::DefaultWebProxy.GetType().FullName)"""
$m = $env:PSModulePath; $env:PSModulePath = $null; $ci = $env:CI; 
$p = Start-Process $Shell -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $script -PassThru
$env:PSModulePath = $m
$end = (Get-Date).AddMinutes(9)
while ((Get-Date) -lt $end -and -not $p.HasExited -and -not (Test-Path "$home2\setup")) { Start-Sleep 5; if (((Get-Date).Second % 30) -lt 5) { Write-Host "$(Get-Date -Format T) $(Get-Content $said -Tail 1 -ErrorAction SilentlyContinue)" } }
Start-Sleep 8
Write-Host "exited: $($p.HasExited)"
Get-Content $said | Write-Host
Write-Host '-- pots node processes'
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*.pots*' } | ForEach-Object { $_.CommandLine } | Write-Host
Write-Host '-- ~\.pots\setup'
Get-ChildItem "$home2\setup" -ErrorAction SilentlyContinue | Select-Object -Expand Name | Write-Host
Write-Host '-- the proxy'
foreach ($f in 'open', 'login') { Get-Content "$log\$f.log" -ErrorAction SilentlyContinue | Group-Object | ForEach-Object { "$f $($_.Count) $($_.Name)" } | Write-Host }
if (-not $p.HasExited) { taskkill /T /F /PID $p.Id | Out-Null }
exit 0
