# Finds (and optionally stops or restarts) what start-hidden.vbs / start-all
# started for this checkout: the website, the Discord bot and the
# auto-updater. Matched by command line and this folder's path, not by window
# title (titles change while a command runs), so another app's bot -- e.g.
# Sovereign's -- is never touched.
#
#   powershell -File scripts\local-procs.ps1 -Check website   # exit 0 if running
#   powershell -File scripts\local-procs.ps1 -Check bot
#   powershell -File scripts\local-procs.ps1 -Check updater
#   powershell -File scripts\local-procs.ps1 -Stop            # stop all three
#   powershell -File scripts\local-procs.ps1 -Restart         # restart the website and bot (their loops start them again),
#                                                             # and the public link if its code changed since it started
param([string]$Check, [switch]$Stop, [switch]$Restart)

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path.TrimEnd('\')
$cmds = Get-CimInstance Win32_Process -Filter "Name='cmd.exe'"
$nodes = Get-CimInstance Win32_Process -Filter "Name='node.exe'"

function Find-Website {
  # The window start-all opened, plus whatever serves the website's port
  # (3000) -- however it was started.
  $port = @(Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
    Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)"
  })
  # The hidden restart loop (scripts\run-website.bat) too, or it would bring
  # the website straight back.
  @($cmds | Where-Object { $_.CommandLine -like '*Capital website*' -or $_.CommandLine -like "*$root\scripts\run-website.bat*" }) + $port | Where-Object { $_ } | Sort-Object ProcessId -Unique
}
function Find-Bot {
  @($cmds | Where-Object { $_.CommandLine -like "*$root\discord-bot\start-bot.bat*" -or $_.CommandLine -like "*$root\scripts\run-bot.bat*" })
}
function Find-Updater {
  @($cmds | Where-Object { $_.CommandLine -like "*$root\scripts\run-updater.bat*" })
}
function Find-Tunnel {
  @($cmds | Where-Object { $_.CommandLine -like "*$root\scripts\run-tunnel.bat*" })
}
# The node process a loop runs (a direct child of its cmd).
function Child-Nodes($loops) {
  $ids = @($loops | ForEach-Object { $_.ProcessId })
  @($nodes | Where-Object { $ids -contains $_.ParentProcessId })
}

if ($Check -eq 'website') { if (Find-Website) { exit 0 } else { exit 1 } }
if ($Check -eq 'bot') { if (Find-Bot) { exit 0 } else { exit 1 } }
if ($Check -eq 'updater') { if (Find-Updater) { exit 0 } else { exit 1 } }
if ($Check -eq 'tunnel') { if (Find-Tunnel) { exit 0 } else { exit 1 } }

if ($Restart) {
  # Only the node processes: their loops (run-website.bat, start-bot.bat)
  # start them again with the new code within seconds.
  foreach ($pair in @(@('Website', (Child-Nodes (Find-Website))), @('Bot', (Child-Nodes (Find-Bot))))) {
    $name = $pair[0]; $procs = @($pair[1] | Where-Object { $_ })
    if (-not $procs.Count) { Write-Output "$name was not running."; continue }
    foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    Write-Output "$name restarting."
  }
  # The public link only if its own code changed since it started: restarting
  # it takes https://nc-capital.pages.dev offline for a minute. Its loop and
  # cloudflared go too (the whole tree), and start-hidden.vbs starts it fresh.
  $tunnelLoops = @(Find-Tunnel)
  $codeTime = (Get-Item (Join-Path $root 'scripts\tunnel.js'), (Join-Path $root 'lib\hostLease.js') -ErrorAction SilentlyContinue |
    Measure-Object LastWriteTime -Maximum).Maximum
  if ($codeTime -and @(Child-Nodes $tunnelLoops | Where-Object { $_.CreationDate -lt $codeTime }).Count) {
    foreach ($p in $tunnelLoops) { & taskkill /pid $p.ProcessId /t /f *> $null }
    Start-Process wscript.exe -ArgumentList "`"$root\scripts\start-hidden.vbs`"" -WindowStyle Hidden
    Write-Output 'Public link restarting (its code changed).'
  }
}

if ($Stop) {
  foreach ($pair in @(@('Website', (Find-Website)), @('Bot', (Find-Bot)), @('Updater', (Find-Updater)), @('Public link', (Find-Tunnel)))) {
    $name = $pair[0]; $procs = @($pair[1] | Where-Object { $_ })
    if (-not $procs.Count) { Write-Output "$name was not running."; continue }
    foreach ($p in $procs) { & taskkill /pid $p.ProcessId /t /f *> $null }
    Write-Output "$name stopped."
  }
}
