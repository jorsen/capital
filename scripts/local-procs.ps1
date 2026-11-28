# Finds (and optionally stops) the windows start-all.bat opened for this
# checkout: the website (npm run dev) and the Discord bot (start-bot.bat).
# Matched by command line and this folder's path, not by window title
# (titles change while a command runs), so another app's bot -- e.g.
# Sovereign's -- is never touched.
#
#   powershell -File scripts\local-procs.ps1 -Check website   # exit 0 if running
#   powershell -File scripts\local-procs.ps1 -Check bot
#   powershell -File scripts\local-procs.ps1 -Stop            # stop both
param([string]$Check, [switch]$Stop)

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path.TrimEnd('\')
$cmds = Get-CimInstance Win32_Process -Filter "Name='cmd.exe'"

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

if ($Check -eq 'website') { if (Find-Website) { exit 0 } else { exit 1 } }
if ($Check -eq 'bot') { if (Find-Bot) { exit 0 } else { exit 1 } }

if ($Stop) {
  foreach ($pair in @(@('Website', (Find-Website)), @('Bot', (Find-Bot)))) {
    $name = $pair[0]; $procs = @($pair[1] | Where-Object { $_ })
    if (-not $procs.Count) { Write-Output "$name was not running."; continue }
    foreach ($p in $procs) { & taskkill /pid $p.ProcessId /t /f *> $null }
    Write-Output "$name stopped."
  }
}
