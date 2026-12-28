# Run case.ts, as a new Windows user 张三 for the mode user, else as the runner's user. PowerShell 7 reads this as UTF-8.
param([string] $Mode, [string] $Layout, [string] $Packs, [string] $Version, [string] $Out)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Get-CimInstance Win32_OperatingSystem | Format-List Caption, Version, Locale, CodeSet
Get-PSDrive -PSProvider FileSystem | Format-Table Name, Root, Free
Get-Volume | Format-Table DriveLetter, FileSystem, DriveType, Size
if (-not (Test-Path 'D:\')) { throw 'this runner has no drive D:' }
if ((Get-Item 'D:\').LinkType) { throw 'D: is a link' }
# npm takes 7 minutes on this runner's C: without this.
try { Set-MpPreference -DisableRealtimeMonitoring $true; Add-MpPreference -ExclusionPath 'C:\', 'D:\' } catch { Write-Host $_ }
New-Item -ItemType Directory -Force 'D:\npm-cache' | Out-Null
$node = (Get-Command node.exe).Source
$case = Join-Path $PSScriptRoot 'case.ts'
New-Item -ItemType Directory -Force $Out | Out-Null
$result = Join-Path $Out "$Mode-$Layout-$Version.json"
if ($Mode -ne 'user') {
  & $node $case $Mode $Layout $Packs $Version $result
  exit $LASTEXITCODE
}
$name = '张三'
$password = 'Aa1!' + [guid]::NewGuid().ToString('N').Substring(0, 10)
Write-Host "::add-mask::$password"
net user $name $password /add
if ($LASTEXITCODE -ne 0) { throw 'net user failed' }
foreach ($dir in 'D:\软件', 'D:\程序', 'D:\npm-cache', $Out) { New-Item -ItemType Directory -Force $dir | Out-Null; icacls $dir /grant "${name}:(OI)(CI)F" /Q | Out-Null }
icacls (Split-Path (Split-Path $PSScriptRoot)) /grant "${name}:(OI)(CI)RX" /Q | Out-Null
icacls $Packs /grant "${name}:(OI)(CI)RX" /Q /T | Out-Null
# C:\nodejs24, where a user cannot write.
Copy-Item -Recurse (Split-Path $node) 'C:\nodejs24'
$credential = [pscredential]::new($name, (ConvertTo-SecureString $password -AsPlainText -Force))
$log = Join-Path $Out 'out.log'
$errors = Join-Path $Out 'err.log'
$process = Start-Process $node -ArgumentList "`"$case`" $Mode $Layout `"$Packs`" $Version `"$result`"" -Credential $credential -LoadUserProfile -WorkingDirectory 'C:\' -RedirectStandardOutput $log -RedirectStandardError $errors -PassThru -WindowStyle Hidden
$null = $process.Handle
$done = $process.WaitForExit(50 * 60 * 1000)
Get-Content -Encoding utf8 $log
Get-Content -Encoding utf8 $errors
if (-not $done) { taskkill /PID $process.Id /T /F; throw 'the case took more than 50 minutes' }
exit $process.ExitCode
