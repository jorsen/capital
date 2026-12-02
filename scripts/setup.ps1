# Capital Records Setup -- everything a Windows PC needs, in one go.
#
# Run by "Capital Records Setup.exe" (or install.bat). On a fresh PC it:
#   1. installs what's missing (Node.js, Git) with winget, or a direct download
#   2. downloads the app from GitHub (or updates it), into "Capital Records"
#   3. installs its packages
#   4. sets up the settings: the shared passphrase, and whether this PC is
#      the HOST (runs the Discord bot and the public site nc-capital.pages.dev)
#   5. host only: checks the bot token, links nc-capital.pages.dev, keeps the
#      PC awake
#   6. starts everything hidden, makes the shortcuts, opens the site
# Safe to run again: it updates and repairs, and keeps existing settings.
#
# -Unattended takes the answers from environment variables instead of asking
# (SETUP_ROLE=host|member, ENV_PASSPHRASE, SETUP_BOT_TOKEN, SETUP_KEEP_AWAKE=y|n);
# -NoStart skips step 6 (for testing).
param(
  [string]$LauncherDir = '',
  [string]$AppDir = '',
  [switch]$Unattended,
  [switch]$NoStart
)

$ErrorActionPreference = 'Stop'
if ($LauncherDir) { try { $LauncherDir = (Resolve-Path $LauncherDir).Path.TrimEnd('\') } catch { } }
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
try { $Host.UI.RawUI.WindowTitle = 'Capital Records Setup' } catch { }
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$RepoUrl = 'https://github.com/jorsen/capital.git'
$PublicSite = 'https://nc-capital.pages.dev'
$MinNode = [version]'22.9.0'
$TotalSteps = 6
$LogFile = Join-Path $env:TEMP 'capital-records-setup.log'
try { Start-Transcript -Path $LogFile -Force | Out-Null } catch { }

# ---------------------------------------------------------------- display --

function Show-Banner {
  try { Clear-Host } catch { } # no console when run by the windowed installer
  $gold = 'DarkYellow'
  Write-Host ''
  Write-Host '   +--------------------------------------------------------+' -ForegroundColor $gold
  Write-Host '   |                                                        |' -ForegroundColor $gold
  Write-Host '   |      C A P I T A L   R E C O R D S    --   Setup       |' -ForegroundColor Yellow
  Write-Host '   |      Night Crows guild tracker                         |' -ForegroundColor Gray
  Write-Host '   |                                                        |' -ForegroundColor $gold
  Write-Host '   +--------------------------------------------------------+' -ForegroundColor $gold
  Write-Host ''
  Write-Host '   This sets up Capital Records on this PC. It takes about' -ForegroundColor Gray
  Write-Host '   5 minutes; just answer the questions when asked.' -ForegroundColor Gray
}
function Step([int]$n, [string]$text) {
  Write-Host ''
  Write-Host "  STEP $n of $TotalSteps " -ForegroundColor Black -BackgroundColor DarkYellow -NoNewline
  Write-Host "  $text" -ForegroundColor White
  Write-Host ('  ' + ('-' * 58)) -ForegroundColor DarkGray
}
function Ok([string]$t)   { Write-Host '    [ OK ] ' -ForegroundColor Green -NoNewline; Write-Host $t }
function Info([string]$t) { Write-Host '           ' -NoNewline; Write-Host $t -ForegroundColor Gray }
function Warn([string]$t) { Write-Host '    [ !! ] ' -ForegroundColor Yellow -NoNewline; Write-Host $t -ForegroundColor Yellow }
function Bad([string]$t)  { Write-Host '    [FAIL] ' -ForegroundColor Red -NoNewline; Write-Host $t -ForegroundColor Red }
function Ask([string]$q) {
  Write-Host ''
  Write-Host '    ?  ' -ForegroundColor Cyan -NoNewline
  Write-Host $q -ForegroundColor White
}

function Read-YesNo([string]$question, [bool]$default, [string]$envName) {
  if ($Unattended) { $v = [Environment]::GetEnvironmentVariable($envName); if ($v) { return $v -match '^(y|yes|host|true|1)$' }; return $default }
  $hint = '[y/N]'; if ($default) { $hint = '[Y/n]' }
  for (;;) {
    Ask "$question $hint"
    $a = (Read-Host '       ').Trim().ToLower()
    if (-not $a) { return $default }
    if ($a -in 'y', 'yes') { return $true }
    if ($a -in 'n', 'no') { return $false }
    Warn 'Please type Y or N.'
  }
}
function Read-Secret([string]$question, [string]$envName) {
  if ($Unattended) { return [Environment]::GetEnvironmentVariable($envName) }
  Ask $question
  $s = Read-Host '       ' -AsSecureString
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { return ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)).Trim() } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}

function Stop-Setup([string]$message, [string]$help) {
  Write-Host ''
  Bad $message
  if ($help) { foreach ($line in $help -split "`n") { Info $line } }
  Write-Host ''
  Info "A full log is saved at: $LogFile"
  Info 'Fix the problem above and run Setup again -- it picks up where it left off.'
  try { Stop-Transcript | Out-Null } catch { }
  if (-not $Unattended) { Write-Host ''; Read-Host '    Press Enter to close' | Out-Null }
  exit 1
}

# Runs a command, showing its output dimmed. Returns $true on success.
function Invoke-Quiet([string]$commandLine, [string]$workDir = $null) {
  $old = Get-Location
  if ($workDir) { Set-Location $workDir }
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try {
    & cmd.exe /d /c "$commandLine 2>&1" | ForEach-Object { Write-Host "           $_" -ForegroundColor DarkGray }
    return ($LASTEXITCODE -eq 0)
  } finally {
    $ErrorActionPreference = $prev
    Set-Location $old
  }
}
# Runs a command in this window as-is (for ones that ask questions / open the browser).
function Invoke-Live([string]$commandLine, [string]$workDir) {
  $old = Get-Location
  Set-Location $workDir
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { & cmd.exe /d /c $commandLine; return ($LASTEXITCODE -eq 0) } finally { $ErrorActionPreference = $prev; Set-Location $old }
}

function Update-PathFromSystem {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function Get-NodeVersion {
  try { $v = (& node -v 2>$null); if ($v -match 'v(\d+\.\d+\.\d+)') { return [version]$Matches[1] } } catch { }
  return $null
}
function Test-Command([string]$name) { return [bool](Get-Command $name -ErrorAction SilentlyContinue) }
function Test-Winget { return (Test-Command 'winget') }

# ------------------------------------------------------------- 1. the PC --

Show-Banner

Step 1 'Checking this PC'

if ([Environment]::OSVersion.Platform -ne 'Win32NT') { Stop-Setup 'This setup is for Windows PCs.' }
Ok "Windows $([Environment]::OSVersion.Version.Major) ($env:COMPUTERNAME)"

try {
  Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com' -Method Head -TimeoutSec 20 | Out-Null
  Ok 'Internet connection'
} catch {
  Stop-Setup 'No internet connection (could not reach github.com).' 'Connect to the internet, then run Setup again.'
}

# Node.js
$node = Get-NodeVersion
if ($node -and $node -ge $MinNode) {
  Ok "Node.js $node"
} else {
  if ($node) { Warn "Node.js $node is too old (need $MinNode or newer) -- updating it..." } else { Info 'Node.js is not installed -- installing it (Windows may ask for permission)...' }
  $installed = $false
  if (Test-Winget) {
    $installed = Invoke-Quiet 'winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements'
    Update-PathFromSystem
  }
  if (-not (Get-NodeVersion) -or (Get-NodeVersion) -lt $MinNode) {
    Info 'Downloading Node.js from nodejs.org...'
    try {
      $lts = (Invoke-RestMethod 'https://nodejs.org/dist/index.json' -TimeoutSec 30 | Where-Object { $_.lts } | Select-Object -First 1).version
      $msi = Join-Path $env:TEMP "node-$lts-x64.msi"
      Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/$lts/node-$lts-x64.msi" -OutFile $msi
      Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /passive /norestart" -Verb RunAs -Wait
      Update-PathFromSystem
    } catch { }
  }
  $node = Get-NodeVersion
  if ($node -and $node -ge $MinNode) { Ok "Node.js $node installed" }
  else { Stop-Setup 'Could not install Node.js.' "Install the LTS version from https://nodejs.org by hand,`nthen run Setup again." }
}

# Git
if (Test-Command 'git') {
  Ok ((& git --version) -replace 'git version', 'Git')
} else {
  Info 'Git is not installed -- installing it (Windows may ask for permission)...'
  if (Test-Winget) {
    Invoke-Quiet 'winget install --id Git.Git -e --silent --accept-package-agreements --accept-source-agreements' | Out-Null
    Update-PathFromSystem
  }
  if (-not (Test-Command 'git')) {
    Info 'Downloading Git from github.com...'
    try {
      $rel = Invoke-RestMethod 'https://api.github.com/repos/git-for-windows/git/releases/latest' -TimeoutSec 30
      $asset = $rel.assets | Where-Object { $_.name -match '^Git-.*-64-bit\.exe$' } | Select-Object -First 1
      $exe = Join-Path $env:TEMP $asset.name
      Invoke-WebRequest -UseBasicParsing $asset.browser_download_url -OutFile $exe
      Start-Process $exe -ArgumentList '/VERYSILENT /NORESTART' -Verb RunAs -Wait
      Update-PathFromSystem
    } catch { }
  }
  if (Test-Command 'git') { Ok 'Git installed' }
  else { Stop-Setup 'Could not install Git.' "Install it from https://git-scm.com by hand,`nthen run Setup again." }
}

# ------------------------------------------------------------- 2. the app --

Step 2 'Getting the Capital Records app'

$isCheckout = { param($d) $d -and (Test-Path (Join-Path $d 'package.json')) -and (Test-Path (Join-Path $d 'scripts\setup-env.js')) }

# When Setup runs from "Capital Records Setup.exe" inside the app folder,
# Windows won't let git replace that running .exe ("unable to unlink old
# 'Capital Records Setup.exe'"), which breaks the update. Windows does allow
# renaming a running .exe: move it to .old and put an unlocked copy in its
# place for git to overwrite. The .old is cleared on the next run.
function Unlock-SetupExe([string]$dir) {
  $exe = Join-Path $dir 'Capital Records Setup.exe'
  $old = "$exe.old"
  Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue
  if (-not (Test-Path -LiteralPath $exe) -or (Test-Path -LiteralPath $old)) { return }
  try {
    Rename-Item -LiteralPath $exe -NewName (Split-Path $old -Leaf) -ErrorAction Stop
    try { Copy-Item -LiteralPath $old -Destination $exe -ErrorAction Stop }
    catch { Rename-Item -LiteralPath $old -NewName (Split-Path $exe -Leaf) -ErrorAction SilentlyContinue }
  } catch { }
}
if (-not $AppDir) {
  if (& $isCheckout $LauncherDir) { $AppDir = $LauncherDir }
  elseif (& $isCheckout (Split-Path $PSScriptRoot -Parent)) { $AppDir = Split-Path $PSScriptRoot -Parent }
  else { $AppDir = Join-Path $env:USERPROFILE 'Capital Records' }
}

if (Test-Path (Join-Path $AppDir '.git')) {
  Info "Found it in $AppDir -- updating..."
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $dirty = @(& git -C $AppDir status --porcelain --untracked-files=no 2>$null | ForEach-Object { $_.Substring(3).Trim() } | Where-Object { $_ })
  # npm rewrites its lock files on some PCs -- not a real edit, and it would
  # block updates for good: undo just those.
  $lockOnly = @($dirty | Where-Object { $_ -match '(^|/)package-lock\.json$' })
  if ($dirty.Count -and $lockOnly.Count -eq $dirty.Count) {
    & git -C $AppDir checkout -- @lockOnly 2>$null
    $dirty = @()
  }
  $ErrorActionPreference = $prev
  if ($dirty.Count) {
    Warn "This copy has local code changes ($($dirty -join ', ')), so it was not updated (they are kept)."
  } else {
    Unlock-SetupExe $AppDir
    if (Invoke-Quiet "git -C `"$AppDir`" pull --ff-only") { Ok 'Up to date with GitHub' }
    else { Warn 'Could not update from GitHub right now -- continuing with the copy already here.' }
  }
} elseif (& $isCheckout $AppDir) {
  # A copy downloaded as a ZIP from GitHub ("capital-main"): the app's files
  # but no .git, so it could never update. Link it to GitHub and bring it to
  # the latest version; untracked files (.env.local, node_modules, logs) stay.
  Info "Found a ZIP copy in $AppDir -- linking it to GitHub so it can update..."
  Remove-Item (Join-Path $AppDir '.git') -Recurse -Force -ErrorAction SilentlyContinue  # left by a failed earlier try
  $fetched = (Invoke-Quiet 'git init -q' $AppDir) -and
             (Invoke-Quiet 'git symbolic-ref HEAD refs/heads/main' $AppDir) -and
             (Invoke-Quiet "git remote add origin $RepoUrl" $AppDir) -and
             (Invoke-Quiet 'git fetch --depth 50 origin main' $AppDir)
  if (-not $fetched) {
    Remove-Item (Join-Path $AppDir '.git') -Recurse -Force -ErrorAction SilentlyContinue
    Stop-Setup 'Could not download the latest app from GitHub.' 'Check the internet connection and run Setup again.'
  }
  Unlock-SetupExe $AppDir
  $linked = (Invoke-Quiet 'git reset -q --hard origin/main' $AppDir) -and
            (Invoke-Quiet 'git branch -q --set-upstream-to=origin/main' $AppDir)
  if (-not $linked) {
    Remove-Item (Join-Path $AppDir '.git') -Recurse -Force -ErrorAction SilentlyContinue
    Stop-Setup "Could not update the files in $AppDir (see the git message above)." 'Close any program using files in that folder, then run Setup again.'
  }
  Ok 'Linked to GitHub and up to date'
} else {
  if ((Test-Path $AppDir) -and (Get-ChildItem $AppDir -Force | Select-Object -First 1)) {
    Stop-Setup "The folder $AppDir already exists and isn't a Capital Records copy." 'Rename or delete that folder, then run Setup again.'
  }
  Info "Downloading into $AppDir ..."
  if (-not (Invoke-Quiet "git clone --depth 50 $RepoUrl `"$AppDir`"")) { Stop-Setup 'Could not download the app from GitHub.' 'Check the internet connection and run Setup again.' }
  Ok 'Downloaded'
}
Set-Location $AppDir
$version = (Get-Content (Join-Path $AppDir 'package.json') -Raw | ConvertFrom-Json).version
$commit = ''
try { $commit = (& git -C $AppDir rev-parse --short HEAD 2>$null) } catch { }
Ok "Capital Records v$version $commit"

# -------------------------------------------------------- 3. packages --

Step 3 'Installing the app''s components'
Info 'This is the longest step (1-3 minutes)...'
if (-not (Invoke-Quiet 'npm install --no-audit --no-fund --loglevel=error' $AppDir)) { Stop-Setup 'Installing the website''s components failed.' 'Check the internet connection and run Setup again.' }
Ok 'Website components'
if (-not (Invoke-Quiet 'npm install --no-audit --no-fund --loglevel=error' (Join-Path $AppDir 'discord-bot'))) { Stop-Setup 'Installing the bot''s components failed.' 'Check the internet connection and run Setup again.' }
Ok 'Discord bot components'

# --------------------------------------------------------- 4. settings --

Step 4 'Settings'

$envFile = Join-Path $AppDir '.env.local'
$envText = ''
if (Test-Path $envFile) { $envText = Get-Content $envFile -Raw }
$hasDb = $envText -match '(?m)^DATABASE_URL=\S'
$hadBot = $envText -match '(?m)^DISCORD_BOT_TOKEN=\S'

$passphrase = $null
if ($hasDb) {
  Ok 'Database connection already set up on this PC (kept)'
} else {
  Info 'The live database address is stored in the app, locked with a passphrase.'
  Info 'Ask the admin for it (they send it privately).'
  for ($try = 1; $try -le 3; $try++) {
    $passphrase = Read-Secret 'Passphrase (typing is hidden):' 'ENV_PASSPHRASE'
    $env:ENV_PASSPHRASE = $passphrase
    $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    & node -e "require('./scripts/env-secret').unlockShared().then(()=>process.exit(0),()=>process.exit(1))" 2>$null
    $unlocked = ($LASTEXITCODE -eq 0)
    $ErrorActionPreference = $prev
    if ($unlocked) { Ok 'Passphrase accepted'; break }
    if ($Unattended -or $try -eq 3) { Stop-Setup 'Wrong passphrase.' 'Double-check it with the admin, then run Setup again.' }
    Warn "That passphrase didn't work -- try again ($try of 3)."
  }
}

Write-Host ''
Info 'One PC is the HOST: it runs the Discord bot (screenshot attendance,'
Info "Save buttons, scheduled jobs) and the public site $PublicSite."
Info 'Every other PC just runs the website for itself.'
Info 'Only ONE PC may be the host -- two would answer every Discord post twice.'
$isHost = Read-YesNo 'Is this PC the HOST?' $hadBot 'SETUP_ROLE'

$botToken = $null
if ($isHost) {
  $existing = $null
  if ($envText -match '(?m)^DISCORD_BOT_TOKEN=(\S+)') { $existing = $Matches[1] }
  $candidates = @()
  if ($existing) { $candidates += $existing }
  for ($try = 1; $try -le 3; $try++) {
    if ($candidates.Count) { $t = $candidates[0]; $candidates = @() }
    else {
      Info 'Bot token: Discord Developer Portal -> capital-records -> Bot -> Reset Token.'
      $t = Read-Secret 'Discord bot token (typing is hidden):' 'SETUP_BOT_TOKEN'
    }
    try {
      $me = Invoke-RestMethod -Uri 'https://discord.com/api/v10/users/@me' -Headers @{ Authorization = "Bot $t" } -TimeoutSec 20
      Ok "Bot token works (logged in as $($me.username))"
      $botToken = $t
      break
    } catch {
      if ($existing -and $t -eq $existing) { Warn 'The bot token saved on this PC no longer works -- enter the new one.'; $try--; $existing = $null; continue }
      if ($Unattended -or $try -eq 3) { Stop-Setup 'Discord did not accept that bot token.' 'Reset it in the Developer Portal and run Setup again.' }
      Warn "Discord didn't accept that token -- try again ($try of 3)."
    }
  }
}

# Write .env.local with the answers (scripts/setup-env.js does the file and tests the database).
if ($passphrase) { $env:ENV_PASSPHRASE = $passphrase }
if ($isHost) { $env:SETUP_BOT_TOKEN = $botToken } else { $env:SETUP_BOT_TOKEN = 'none' }
if (-not (Invoke-Quiet 'node scripts\setup-env.js' $AppDir)) { Stop-Setup 'Could not connect to the database.' 'Check the internet connection and run Setup again.' }
Remove-Item Env:\ENV_PASSPHRASE -ErrorAction SilentlyContinue
Remove-Item Env:\SETUP_BOT_TOKEN -ErrorAction SilentlyContinue
Ok 'Settings saved and the live database answered'
if (-not $isHost -and $hadBot) { Info 'This PC is no longer the host (bot token removed).' }

# ------------------------------------------------------- 5. host extras --

Step 5 'Host features'
if (-not $isHost) {
  Ok 'Not the host -- nothing to do here'
} else {
  # No Cloudflare account or login needed: the tunnel proves itself to
  # nc-capital.pages.dev with the bot token (scripts\tunnel.js).
  Ok "$PublicSite will point to this PC once it starts (no sign-in needed)"

  if (Read-YesNo 'Keep this PC awake (no sleep while plugged in) so the site stays up?' $true 'SETUP_KEEP_AWAKE') {
    & powercfg /change standby-timeout-ac 0 2>$null
    & powercfg /change hibernate-timeout-ac 0 2>$null
    Ok 'Sleep turned off while plugged in'
  } else {
    Info 'Left as is. A sleeping PC takes the site and the bot offline.'
  }
}

# ----------------------------------------------------------- 6. start --

Step 6 'Starting Capital Records'
if ($NoStart) {
  Ok 'Skipped (-NoStart)'
} else {
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $AppDir 'scripts\local-procs.ps1') -Stop | Out-Null
  Remove-Item (Join-Path ([Environment]::GetFolderPath('Startup')) 'Capital cave attendance bot.lnk') -ErrorAction SilentlyContinue
  $ws = New-Object -ComObject WScript.Shell
  $vbs = Join-Path $AppDir 'scripts\start-hidden.vbs'
  $icon = Join-Path $AppDir 'assets\capital-records.ico'
  foreach ($spec in @(
      @{ Path = (Join-Path ([Environment]::GetFolderPath('Startup')) 'Capital Records.lnk'); Args = "`"$vbs`""; Desc = 'Starts Capital Records in the background' },
      @{ Path = (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Capital Records.lnk'); Args = "`"$vbs`" open"; Desc = 'Open Capital Records (starts it if needed)' })) {
    $s = $ws.CreateShortcut($spec.Path)
    $s.TargetPath = 'wscript.exe'; $s.Arguments = $spec.Args; $s.WorkingDirectory = $AppDir
    $s.IconLocation = "$icon,0"; $s.Description = $spec.Desc; $s.Save()
  }
  Ok 'Starts by itself whenever you sign in to Windows'
  Ok '"Capital Records" shortcut on the desktop'
  Start-Process wscript.exe -ArgumentList "`"$vbs`""
  Info 'Starting the website (about 30 seconds the first time)...'
  $up = $false
  for ($i = 0; $i -lt 40 -and -not $up; $i++) {
    Start-Sleep -Seconds 2
    try { Invoke-WebRequest -UseBasicParsing 'http://localhost:3000/api/version' -TimeoutSec 5 | Out-Null; $up = $true } catch { }
  }
  if ($up) { Ok 'Website is running' } else { Warn "The website is still starting -- see $AppDir\logs\website.log if it doesn't open." }
}

# --------------------------------------------------------------- done --

Write-Host ''
Write-Host '   +--------------------------------------------------------+' -ForegroundColor Green
Write-Host '   |   All set!  Capital Records is installed and running.  |' -ForegroundColor Green
Write-Host '   +--------------------------------------------------------+' -ForegroundColor Green
Write-Host ''
Write-Host '     On this PC:   ' -NoNewline; Write-Host 'http://localhost:3000' -ForegroundColor Cyan
if ($isHost) { Write-Host '     Public:       ' -NoNewline; Write-Host $PublicSite -ForegroundColor Cyan }
Write-Host '     Desktop:      ' -NoNewline; Write-Host '"Capital Records" shortcut' -ForegroundColor Cyan
Write-Host '     App folder:   ' -NoNewline; Write-Host $AppDir -ForegroundColor Cyan
Write-Host ''
Info 'It runs quietly in the background, starts with Windows, restarts'
Info 'itself if it crashes, and updates itself from GitHub.'
if ($isHost) { Info 'This PC is the HOST: keep it on (and signed in) for the bot and public site.' }
try { Stop-Transcript | Out-Null } catch { }
if (-not $Unattended -and -not $NoStart) {
  Write-Host ''
  Read-Host '    Press Enter to open Capital Records' | Out-Null
  Start-Process 'http://localhost:3000'
}
exit 0
