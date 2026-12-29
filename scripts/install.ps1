# Install Pots (the npm package pi-durable-bot) on Windows, then set up a bot with pots init. In PowerShell:
#
#   irm https://pots.sh/install.ps1 | iex
#
# Pots needs Git for Windows, for its bash, and Node.js 24 or newer. Git comes from winget when it is missing, or from a
# mirror in China when winget cannot get it; Windows may ask you to allow it. This uses the node on PATH when it is new
# enough and npm can install into its global folder. Else it puts Node.js 24 into ~\.pots\node, only for Pots: a Node.js
# of your own stays as it is. So it does when that one misreads the names of your folders (Find-Misread). The pots command
# goes into ~\.pots\bin, first on your PATH. When this computer has bots already, it updates Pots and restarts its service
# instead of making another bot, so run it again to update.
#
# Environment: POTS_NO_INIT=1, install only; POTS_HOME, Pots' folder (~\.pots); POTS_PACKAGE, what npm installs
# (pi-durable-bot), such as a packed .tgz to test; POTS_NODE_MIRROR, where Node.js comes from (https://nodejs.org/dist).
#
# iex runs this in your own PowerShell, so it never calls exit, which would close the window: it says what went wrong
# and stops. Everything is in one script block, which runs on the last line: a download that breaks off runs nothing.

& {
 try {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  function Say([string] $Text) { Write-Host $Text }
  # A check mark where the console shows Unicode.
  function Ok([string] $Text) { Write-Host "$(if ([Console]::OutputEncoding.CodePage -eq 65001) { [char]0x2714 } else { '+' }) $Text" }
  function Fail([string] $Text) { throw "Pots install: $Text" }

  # The last lines. This file is ASCII only: Windows PowerShell may read a download that names no character set as
  # Latin-1, so the words of other languages are in pots init, not here.
  function Words([string] $Key, [string] $Value = '') {
    switch ($Key) {
      'updated' { Say "Pots is now $Value. To talk to your bot, type pots chat. To make another bot, type pots init." }
      'no-terminal' { Say 'There is no terminal here, so pots init did not run. To make your bot, run pots init in a terminal.' }
      'next' { Say 'To make your bot, run pots init.' }
    }
  }

  # The folders that an installer added to PATH for new programs, such as Git's, at the end of this window's PATH.
  function Add-NewPath {
    $now = $env:Path -split ';'
    foreach ($scope in 'Machine', 'User') {
      foreach ($dir in ([string][Environment]::GetEnvironmentVariable('Path', $scope)) -split ';') {
        if ($dir -and $now -notcontains $dir) { $env:Path = "$env:Path;$dir"; $now += $dir }
      }
    }
  }

  # Git Bash as pi finds it: Git for Windows in Program Files, or of the git on PATH.
  function Find-GitBash {
    foreach ($dir in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
      if ($dir -and (Test-Path (Join-Path $dir 'Git\bin\bash.exe'))) { return $true }
    }
    $git = Get-Command git.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $git) { return $false }
    # Git 2.47 and newer say where their shell is: <root>\usr\bin\sh.exe.
    try { $shell = & $git.Source var GIT_SHELL_PATH 2>$null } catch { return $false }
    if (-not $shell) { return $false }
    return Test-Path (Join-Path (Split-Path (Split-Path (Split-Path $shell))) 'bin\bash.exe')
  }

  # From node --version, such as v24.23.0: Windows PowerShell passes no quotes inside an argument to a program.
  function Node-Major([string] $Node) {
    try { $version = & $Node --version } catch { return 0 }
    if ($LASTEXITCODE -eq 0 -and "$version" -match '^v(\d+)\.') { return [int]$Matches[1] }
    return 0
  }

  # The first of Pots' folders whose name a Node.js misreads: before 24.15, and before 25.9 of Node.js 25, rmSync and cpSync
  # take a name that is not ASCII, such as that of a Chinese user, in the wrong code page. A file stays that Pots deletes,
  # or Node.js ends without a word. https://github.com/nodejs/node/issues/58768
  function Find-Misread([string] $Node, [string] $Prefix) {
    if ("$(& $Node --version)" -notmatch '^v(24\.(\d|1[0-4])|25\.[0-8])\.') { return }
    $env:USERPROFILE, $potsDir, $Prefix | Where-Object { $_ -match '[^\x00-\x7f]' } | Select-Object -First 1
  }

  # Run npm for a path: npm writes UTF-8, and PowerShell reads what a program writes in the console's code page.
  function Read-Utf8([scriptblock] $Run) {
    $before = [Console]::OutputEncoding
    # A PowerShell without a console, such as a remote one, cannot change it.
    try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
    try { & $Run } finally { try { [Console]::OutputEncoding = $before } catch { } }
  }

  # Whether this user can make and write a folder: it, or the first folder above it that exists.
  function Test-Writable([string] $Dir) {
    while ($Dir -and -not (Test-Path $Dir)) { $Dir = Split-Path $Dir }
    if (-not $Dir) { return $false }
    $probe = Join-Path $Dir ".pots-write-test-$PID"
    try { [IO.File]::WriteAllText($probe, ''); Remove-Item $probe -Force; return $true } catch { return $false }
  }

  # Windows PowerShell does not read https_proxy. Windows curl does, like PowerShell 7 and npm.
  function Get-Download([string] $Url, [string] $File) {
    if ($env:https_proxy -and $PSVersionTable.PSEdition -ne 'Core') {
      $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
      if (-not (Test-Path $curl)) { Fail 'To install through https_proxy, update Windows to get curl.exe or run the install line in PowerShell 7.' }
      # Keep the revocation check, but let it work on a network where only the proxy gets out.
      & $curl -fsSL --ssl-revoke-best-effort -o $File $Url
      if ($LASTEXITCODE -ne 0) { Fail "Could not download $Url through https_proxy. Check the proxy address and make sure Windows curl is up to date." }
      return
    }
    Invoke-WebRequest $Url -OutFile $File -UseBasicParsing
  }

  # This PC's processor, also from a 32-bit PowerShell.
  function Get-Processor { if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE } }

  # Git for Windows from a mirror, for a PC that cannot reach GitHub or has no winget. Only the file whose SHA-256 is
  # that of the release on GitHub runs: https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.2
  $gitMirror = 'https://registry.npmmirror.com/-/binary/git-for-windows/v2.56.1.windows.2'
  $gitFile, $gitSum = if ((Get-Processor) -eq 'ARM64') {
    'Git-2.56.1.2-arm64.exe', '5ff5bb442ad5cfead030b4a3e490dc7e7d74b83f3a6b1ed85c8e66529c36cbff'
  } else {
    'Git-2.56.1.2-64-bit.exe', '4666c08263a3d9e2b2631cc27a4b4b4fac67ce9815470b8fe10219dc09bd8b1f'
  }
  function Install-GitFromMirror {
    $tmp = Join-Path ([IO.Path]::GetTempPath()) "pots-git-$([guid]::NewGuid())"
    New-Item -ItemType Directory $tmp | Out-Null
    try {
      $exe = Join-Path $tmp $gitFile
      try { Get-Download "$gitMirror/$gitFile" $exe } catch { Say $_.Exception.Message; return }
      if ((Get-FileHash $exe -Algorithm SHA256).Hash -ne $gitSum) { Fail "The $gitFile from the mirror is not the one that Git for Windows released: its SHA-256 is different. It did not run. Run the Pots install line again. If that does not help, install Git for Windows from https://git-scm.com/download/win first." }
      # As winget runs it: https://github.com/microsoft/winget-pkgs/tree/master/manifests/g/Git/Git
      try { Start-Process $exe -ArgumentList '/SP-', '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' -Wait } catch { Say $_.Exception.Message }
    } finally {
      Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    }
  }

  # Put Node.js 24 into $nodeDir, from nodejs.org's latest 24 release, checked against its SHA-256.
  function Install-Node([string] $NodeDir) {
    $arch = switch (Get-Processor) { 'AMD64' { 'x64' } 'ARM64' { 'arm64' } default { Fail "Node.js has no build for this processor ($_). Install Node.js 24 or newer, then run this again." } }
    $mirror = if ($env:POTS_NODE_MIRROR) { $env:POTS_NODE_MIRROR } else { 'https://nodejs.org/dist' }
    $tmp = Join-Path ([IO.Path]::GetTempPath()) "pots-node-$([guid]::NewGuid())"
    New-Item -ItemType Directory $tmp | Out-Null
    try {
      $sums = Join-Path $tmp 'SHASUMS256.txt'
      Get-Download "$mirror/latest-v24.x/SHASUMS256.txt" $sums
      $line = Get-Content $sums | Where-Object { $_ -match "^([0-9a-f]{64})\s+(node-v24\.[0-9.]+-win-$arch\.zip)\s*$" } | Select-Object -First 1
      if (-not $line) { Fail "nodejs.org has no Node.js 24 for win-$arch" }
      $null = $line -match "^([0-9a-f]{64})\s+(\S+)"
      $sum = $Matches[1]
      $file = $Matches[2]
      Say "Downloading $($file -replace '\.zip$', '')..."
      Get-Download "$mirror/latest-v24.x/$file" (Join-Path $tmp $file)
      if ((Get-FileHash (Join-Path $tmp $file) -Algorithm SHA256).Hash -ne $sum.ToUpper()) { Fail "$file does not match its SHA-256 in SHASUMS256.txt" }
      $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
      if (Test-Path $tar) {
        # In $tmp, without its path: tar.exe takes its arguments in the ANSI code page, which may lack letters of a path.
        Push-Location -LiteralPath $tmp
        try { & $tar -xf $file } finally { Pop-Location }
        if ($LASTEXITCODE -ne 0) { Fail "could not unpack $file" }
      } else { Expand-Archive (Join-Path $tmp $file) -DestinationPath $tmp }
      New-Item -ItemType Directory -Force (Split-Path $NodeDir) | Out-Null
      if (Test-Path $NodeDir) { Remove-Item -Recurse -Force $NodeDir }
      Move-Item (Join-Path $tmp ($file -replace '\.zip$', '')) $NodeDir
    } finally {
      Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    }
  }

  # Put a folder first on the user's PATH for the programs to come, and on this window's.
  function Add-ToPath([string] $Dir) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    # As written, so that entries such as %USERPROFILE%\bin stay as they are.
    $now = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    $entries = @($now -split ';' | Where-Object { $_ -and $_.TrimEnd('\') -ne $Dir.TrimEnd('\') })
    $key.SetValue('Path', (@($Dir) + $entries) -join ';', 'ExpandString')
    $key.Close()
    # Tell Windows that the environment changed, so new windows get the new PATH.
    [Environment]::SetEnvironmentVariable('POTS_PATH_CHANGED', '1', 'User')
    [Environment]::SetEnvironmentVariable('POTS_PATH_CHANGED', $null, 'User')
    $env:Path = "$Dir;" + (($env:Path -split ';' | Where-Object { $_ -and $_.TrimEnd('\') -ne $Dir.TrimEnd('\') }) -join ';')
  }

  $potsDir = if ($env:POTS_HOME) { $env:POTS_HOME } else { Join-Path $HOME '.pots' }
  $nodeDir = Join-Path $potsDir 'node'
  $binDir = Join-Path $potsDir 'bin'
  $package = if ($env:POTS_PACKAGE) { $env:POTS_PACKAGE } else { 'pi-durable-bot' }
  $env:NPM_CONFIG_UPDATE_NOTIFIER = 'false'

  # Git for Windows.
  $gitFrom = ''
  if (-not (Find-GitBash)) {
    if (Get-Command winget.exe -ErrorAction SilentlyContinue) {
      Say 'Downloading Git for Windows from GitHub with winget. Windows may ask you to allow it.'
      try { winget install --id Git.Git --exact --source winget --silent --accept-package-agreements --accept-source-agreements }
      catch { Say $_.Exception.Message }
      Add-NewPath
    }
    if (-not (Find-GitBash)) {
      Say 'Downloading Git for Windows from registry.npmmirror.com, a mirror in China. Windows may ask you to allow it.'
      Install-GitFromMirror
      Add-NewPath
      $gitFrom = ' (from registry.npmmirror.com)'
    }
    if (-not (Find-GitBash)) { Fail "Pots needs Git for Windows with Git Bash. Get the installer at https://git-scm.com/download/win. If this PC cannot reach GitHub, get it from a mirror in China: $gitMirror/$gitFile . Install it, then run the Pots install line again." }
  }
  Ok "Git for Windows$gitFrom"

  # Which Node.js: the one Pots put here before, the one on PATH, or a new one for Pots only.
  $own = $false
  $misread = $null
  $onPath = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ((Test-Path (Join-Path $nodeDir 'node.exe')) -and (Node-Major (Join-Path $nodeDir 'node.exe')) -ge 24) {
    $own = $true
    Ok "Node.js $(& (Join-Path $nodeDir 'node.exe') --version) (in $nodeDir)"
  } elseif ($onPath -and (Node-Major $onPath.Source) -ge 24 -and (Get-Command npm.cmd -ErrorAction SilentlyContinue) -and (Test-Writable ($prefix = Read-Utf8 { & npm.cmd prefix -g })) -and -not ($misread = Find-Misread $onPath.Source $prefix)) {
    Ok "Node.js $(& $onPath.Source --version) (already installed)"
  } else {
    if ($misread) { Say "The Node.js on PATH ($(& $onPath.Source --version)) has a fault with folders such as $misread. Pots gets a newer Node.js of its own, in $nodeDir; yours stays as it is." }
    elseif ($onPath) { Say "The Node.js on PATH ($(& $onPath.Source --version)) is older than 24, or its npm cannot install here. Pots gets a Node.js of its own, in $nodeDir; yours stays as it is." }
    Install-Node $nodeDir
    $own = $true
    Ok "Node.js $(& (Join-Path $nodeDir 'node.exe') --version) (installed in $nodeDir)"
  }

  # Whether npm's global folder of a prefix has a Pots.
  function Test-Pots([string] $Prefix) { return (Test-Path (Join-Path $Prefix 'node_modules\pi-durable-bot')) -and (Test-Path (Join-Path $Prefix 'pots.cmd')) }

  # Build $package beside the Pots of a prefix. It takes the old one's place once it is whole, as with pots update: npm
  # alone takes the old one away first.
  function Install-Beside([string] $Npm, [string] $Node, [string] $Prefix) {
    $stage = Join-Path $Prefix "node_modules\.pots-update-$PID"
    $settings = Read-Utf8 { & $Npm config get globalconfig --prefix $Prefix }
    & $Npm install --global --prefix $stage --globalconfig $settings --install-links --no-audit --no-fund --loglevel=error $package
    if ($LASTEXITCODE -ne 0) { Fail "npm could not install $package" }
    $place = Join-Path $stage 'node_modules\pi-durable-bot\dist\cli\place.js'
    if (Test-Path $place) {
      & $Node $place $stage
      if ($LASTEXITCODE -ne 0) { Fail "could not install $package" }
    } else {
      # A version from before place.js.
      Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
      & $Npm install --global --prefix $Prefix --no-audit --no-fund --loglevel=error $package
      if ($LASTEXITCODE -ne 0) { Fail "npm could not install $package" }
    }
  }

  # Pots itself.
  Say "Installing $package..."
  if ($own) {
    $node = Join-Path $nodeDir 'node.exe'
    # Pots' Node.js on PATH only while its npm runs: this window keeps the node and npm it had.
    $saved = $env:Path
    $env:Path = "$nodeDir;$env:Path"
    $npm = Join-Path $nodeDir 'npm.cmd'
    try {
      if (Test-Pots $nodeDir) { Install-Beside $npm $node $nodeDir } else { & $npm install --global --prefix $nodeDir --no-audit --no-fund --loglevel=error $package }
    } finally { $env:Path = $saved }
    if ($LASTEXITCODE -ne 0) { Fail "npm could not install $package" }
    $entry = Join-Path $nodeDir 'node_modules\pi-durable-bot\dist\cli\pots.js'
  } else {
    $node = $onPath.Source
    $prefix = Read-Utf8 { & npm.cmd prefix -g }
    if (Test-Pots $prefix) { Install-Beside 'npm.cmd' $node $prefix } else { & npm.cmd install --global --no-audit --no-fund --loglevel=error $package }
    if ($LASTEXITCODE -ne 0) { Fail "npm could not install $package" }
    $entry = Join-Path (Read-Utf8 { & npm.cmd root -g }) 'pi-durable-bot\dist\cli\pots.js'
  }
  if (-not (Test-Path $entry)) { Fail "npm installed $package, but not in $entry" }
  # The pots command for this Node.js, first on PATH: pots.cmd as the gateway writes it at each start, and pots.ps1 for
  # PowerShell, where a .cmd asks "Terminate batch job?" after Ctrl+C.
  New-Item -ItemType Directory -Force $binDir | Out-Null
  $writer = Join-Path (Split-Path $entry) 'pots-cmd.js'
  if (Test-Path $writer) {
    & $node $writer $binDir $node $entry
    if ($LASTEXITCODE -ne 0) { Fail "could not write $(Join-Path $binDir 'pots.cmd')" }
  } else {
    # A version from before pots-cmd.js.
    [IO.File]::WriteAllText((Join-Path $binDir 'pots.cmd'), "@`"$node`" `"$entry`" %*`r`n")
  }
  # With a byte order mark: Windows PowerShell reads a script without one in the old code page, and the paths may have
  # letters outside ASCII, such as a user's name.
  [IO.File]::WriteAllText((Join-Path $binDir 'pots.ps1'), "& `"$node`" `"$entry`" @args`r`nexit `$LASTEXITCODE`r`n", (New-Object Text.UTF8Encoding $true))
  Add-ToPath $binDir
  # PowerShell's default policy on Windows client runs no scripts, and so not pots.ps1. What counts is the policy of a
  # new PowerShell, where pots finds pots.ps1 first, not this one's: -ExecutionPolicy Bypass may change it. Where nothing
  # else set it, this user's policy becomes RemoteSigned, which runs the scripts on this computer. pots.ps1 stays only
  # where a new Windows PowerShell, and a new PowerShell 7 when this is one (it has a policy of its own), run it;
  # elsewhere pots.cmd is the command.
  function Invoke-PowerShell([string] $Exe, [string] $Command) {
    # A child takes -ExecutionPolicy Bypass from PSExecutionPolicyPreference, and PowerShell 7's PSModulePath would make
    # Windows PowerShell load modules it cannot use.
    $policy = $env:PSExecutionPolicyPreference
    $modules = $env:PSModulePath
    $env:PSExecutionPolicyPreference = $null
    $env:PSModulePath = $null
    try {
      $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Command))
      ((& $Exe -NoProfile -NonInteractive -EncodedCommand $encoded) -join ' ').Trim()
    } catch { '' } finally {
      $env:PSExecutionPolicyPreference = $policy
      $env:PSModulePath = $modules
    }
  }
  $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  if ((Invoke-PowerShell $windowsPowerShell 'Get-ExecutionPolicy; Get-ExecutionPolicy -Scope CurrentUser') -eq 'Restricted Undefined') {
    Invoke-PowerShell $windowsPowerShell 'Set-ExecutionPolicy -Scope CurrentUser RemoteSigned -Force' | Out-Null
    # Group Policy may still keep scripts from running.
    if ((Invoke-PowerShell $windowsPowerShell 'Get-ExecutionPolicy -Scope CurrentUser; Get-ExecutionPolicy') -eq 'RemoteSigned RemoteSigned') { Say "PowerShell can now run this user's scripts (RemoteSigned), such as pots.ps1." }
  }
  $hosts = @($windowsPowerShell)
  if ($PSVersionTable.PSEdition -eq 'Core') { $hosts += (Get-Process -Id $PID).Path }
  # A policy that could not be read counts as one that does not run pots.ps1.
  if (@($hosts | Where-Object { (Invoke-PowerShell $_ 'Get-ExecutionPolicy') -notin @('RemoteSigned', 'Unrestricted', 'Bypass') }).Count -gt 0) {
    Remove-Item (Join-Path $binDir 'pots.ps1') -Force
  }

  $version = (& $node $entry --version) -replace '^pots ', ''
  if ($LASTEXITCODE -ne 0 -or -not $version) { Fail 'the pots command does not run' }
  Ok "Pots $version"

  $bots = & $node $entry bot list
  if ($LASTEXITCODE -ne 0) { Fail 'pots bot list failed. Fix what it says above, then run this again.' }
  if ($bots) {
    # An update: the bots are there. The service is written again, for this node and this package; that restarts it.
    if ((& $node $entry status) -match '^service: installed') {
      & $node $entry service install
      if ($LASTEXITCODE -ne 0) { Fail 'Pots is updated, but its service did not start again. See pots service logs.' }
    }
    Words updated $version
  } elseif ($env:POTS_NO_INIT) {
    Words next
  } elseif ([Console]::IsInputRedirected) {
    Words no-terminal
  } else {
    Say 'Starting pots init...'
    Say ''
    # node itself, not pots.cmd: after Ctrl+C, cmd would ask "Terminate batch job?".
    & $node $entry init
  }
 } catch {
  Write-Host $_.Exception.Message -ForegroundColor Red
 }
}
