$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'This test is for a clean hosted runner only.' }
$work = Join-Path $env:RUNNER_TEMP 'pots-admin-roundtrip'
New-Item -ItemType Directory -Force $work | Out-Null
$env:POTS_HOME = Join-Path $work 'home'
$env:PI_CODING_AGENT_DIR = Join-Path $work 'pi'
$env:NPM_CONFIG_PREFIX = Join-Path $work 'prefix'
$env:NPM_CONFIG_PREFER_OFFLINE = 'true'
$env:POTS_NO_INIT = '1'
$env:NO_COLOR = '1'
$root = (Get-Location).Path
$fixture = Join-Path $root 'fixture'
$env:POTS_PACKAGE = Join-Path $fixture 'pi-durable-bot-0.9.15.tgz'
$install = Join-Path $fixture 'install.ps1'
if (-not (Test-Path $env:POTS_PACKAGE) -or -not (Test-Path $install)) { throw 'Missing candidate artifacts' }
Get-FileHash $env:POTS_PACKAGE -Algorithm SHA256
$vb = Join-Path $env:SystemRoot 'System32\vbscript.dll'
foreach ($cap in (Get-WindowsCapability -Online | Where-Object { $_.Name -match 'VBScript' -and $_.State -eq 'Installed' })) {
  Remove-WindowsCapability -Online -Name $cap.Name
}
if (Test-Path $vb) { throw 'System32 still has VBScript' }
Get-WindowsCapability -Online | Where-Object Name -match 'VBScript' | Format-Table Name, State
Write-Host 'PASS: no System32 vbscript.dll'
& $install
$package = Join-Path $env:NPM_CONFIG_PREFIX 'node_modules\pi-durable-bot'
$entry = Join-Path $package 'dist\cli\pots.js'
if (-not (Test-Path $entry)) { throw 'The package was not installed by install.ps1' }
$node = (Get-Command node.exe).Source
function Invoke-Pots {
  & $node $entry @args
  if ($LASTEXITCODE -ne 0) { throw "Pots exited $LASTEXITCODE on '$args'" }
}
function GatewayId {
  $pidFile = Join-Path $env:POTS_HOME 'gateway.pid'
  if (Test-Path $pidFile) { [int](Get-Content $pidFile) }
}
try {
  Invoke-Pots service install
  $gw = GatewayId
  if (-not $gw -or -not (Get-Process -Id $gw -ErrorAction SilentlyContinue)) { throw 'No gateway after install' }
  Invoke-Pots admin --setup
  foreach ($n in 'Pots','Pots admin') {
    $task = Get-ScheduledTask -TaskName $n
    if ($task.Actions.Execute -ne 'wscript.exe' -or $task.Actions.Arguments -notlike '*//E:JScript*') { throw "Wrong launcher for $n" }
    Write-Host "PASS: $n uses $($task.Actions.Execute) $($task.Actions.Arguments)"
  }
  $adminModule = Join-Path $package 'dist\windows\admin.js'
  $before = (Get-ScheduledTaskInfo 'Pots admin').LastRunTime
  Start-Sleep -Seconds 2
  $js = Join-Path $work 'roundtrip.mjs'
  @'
import { pathToFileURL } from "node:url";
const { adminTaskProblem, runThroughTask } = await import(pathToFileURL(process.argv[2]).href);
const issue = adminTaskProblem();
if (issue) throw new Error(issue);
let got = "";
const code = await runThroughTask([process.execPath, "-e", "console.log('POTS_ADMIN_ROUNDTRIP'); process.exit(7)"], { out: (part) => { got += part; } });
if (!got.includes("POTS_ADMIN_ROUNDTRIP") || code !== 7) throw new Error(`Wrong output or exit code: ${got} / ${code}`);
console.log("PASS: the installed admin task executes a command and returns stdout and exit code 7");
'@ | Set-Content -Encoding UTF8 $js
  & $node $js $adminModule
  if ($LASTEXITCODE -ne 0) { throw 'Pots admin task roundtrip failed' }
  if ((Get-ScheduledTaskInfo 'Pots admin').LastRunTime -eq $before) { throw 'Task Scheduler did not run Pots admin again' }
  Stop-Process -Id $gw -Force
  $end = [DateTime]::UtcNow.AddSeconds(45)
  $again = $null
  do {
    Start-Sleep -Milliseconds 400
    $again = GatewayId
  } until (($again -and $again -ne $gw -and (Get-Process -Id $again -ErrorAction SilentlyContinue)) -or [DateTime]::UtcNow -gt $end)
  if (-not $again -or $again -eq $gw -or -not (Get-Process -Id $again -ErrorAction SilentlyContinue)) { throw 'No new gateway after force stop' }
  Write-Host "PASS: gateway came back as process $again"
  Invoke-Pots service restart
  $new = GatewayId
  if (-not $new -or $new -eq $again) { throw 'pots service restart did not change the PID' }
  Invoke-Pots service uninstall
  foreach ($n in 'Pots','Pots admin') {
    if (Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue) { throw "Task still exists: $n" }
  }
  if (Get-Process -Id $new -ErrorAction SilentlyContinue) { throw 'Gateway still runs after uninstall' }
  foreach ($name in 'gateway.js','admin.js','gateway.vbs','admin.vbs') {
    if (Test-Path (Join-Path $env:POTS_HOME "bin\$name")) { throw "Launcher still exists: $name" }
  }
  Write-Host 'PASS: service restart changed the gateway; uninstall removed both tasks and both launchers'
} catch {
  Get-ChildItem (Join-Path $env:POTS_HOME 'logs') -Filter '*.log' -ErrorAction SilentlyContinue | ForEach-Object { Get-Content $_.FullName -Tail 30 }
  throw
}
