$log = $env:RUNNER_TEMP
Start-Process node -ArgumentList 'try/proxy.mjs', '7890', "$log\open.log" -WindowStyle Hidden
Start-Process node -ArgumentList 'try/proxy.mjs', '7891', "$log\login.log", 'us@er:p%w' -WindowStyle Hidden
Set-NetFirewallProfile -All -Enabled True -DefaultOutboundAction Allow -DefaultInboundAction Allow
foreach ($program in "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe", (Get-Command pwsh.exe).Source, "$env:SystemRoot\System32\curl.exe") { New-NetFirewallRule -DisplayName "try $program" -Direction Outbound -Program $program -Action Block | Out-Null }
New-NetFirewallRule -DisplayName 'try 80' -Direction Outbound -Protocol TCP -RemotePort 80 -Action Block | Out-Null
exit 0
