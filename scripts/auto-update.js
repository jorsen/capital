// Keeps this PC's copy of Capital Records up to date with GitHub: every few
// minutes it checks the branch this checkout tracks, and when there are new
// commits it pulls them, reinstalls packages if they changed, and restarts
// the website and the bot so the new code runs. Started hidden by
// scripts/start-hidden.vbs (scripts\run-updater.bat), logging to
// logs\update.log.
//
// Safe by design:
// - fast-forward only, and never on a checkout with local changes (a PC
//   where someone is editing the code is left alone; it says so once);
// - AUTO_UPDATE=off in .env.local turns it off on a PC.
//
// After updating it exits; run-updater.bat starts it again, so a change to
// this file takes effect too.
const { execFileSync } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const EVERY_MS = Number(process.env.AUTO_UPDATE_MINUTES || 2) * 60 * 1000;
const log = (msg) => console.log(`[${new Date().toLocaleString()}] ${msg}`);

function git(...args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 }).trim();
}
function npmInstall(dir) {
  // npm is a .cmd on Windows: run it through cmd.
  execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm install --omit=dev --no-audit --no-fund'], { cwd: dir, stdio: 'inherit', timeout: 600000 });
}
function restartApps() {
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'local-procs.ps1'), '-Restart'], { cwd: ROOT, stdio: 'inherit', timeout: 60000 });
}

let lastNote = '';
function note(msg) {
  // Repeated states (no changes, local edits) are logged once, not every check.
  if (msg !== lastNote) log(msg);
  lastNote = msg;
}

function check() {
  if (process.env.AUTO_UPDATE === 'off') return note('Auto-update is off (AUTO_UPDATE=off).');
  let upstream;
  try {
    upstream = git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}');
  } catch (err) {
    if (err.code === 'ENOENT') return note('Git is not installed -- install it from https://git-scm.com to get updates.');
    return note('This checkout tracks no GitHub branch -- nothing to update from.');
  }
  try {
    git('fetch', '--quiet', 'origin');
  } catch (err) {
    return note(`Could not reach GitHub (${String(err.stderr || err.message).split('\n')[0]}) -- will retry.`);
  }
  const behind = Number(git('rev-list', '--count', `HEAD..${upstream}`));
  if (!behind) return note(`Up to date with ${upstream}.`);
  // Files changed on this PC. npm rewrites its lock files on some PCs (other
  // npm version) -- that isn't anyone's edit, and it blocked updates for
  // good, so it's undone. Anything else is a real local change: kept, and
  // named in the log.
  const localChanges = git('status', '--porcelain', '--untracked-files=no').split('\n').map((l) => l.slice(3).trim()).filter(Boolean);
  const lockOnly = localChanges.filter((f) => /(^|\/)package-lock\.json$/.test(f));
  if (lockOnly.length && lockOnly.length === localChanges.length) {
    git('checkout', '--', ...lockOnly);
    log(`Undid npm's changes to ${lockOnly.join(', ')} so the update can go ahead.`);
  } else if (localChanges.length) {
    return note(`${behind} new commit(s) on ${upstream}, but this PC has local code changes (${localChanges.slice(0, 5).join(', ')}${localChanges.length > 5 ? ', ...' : ''}) -- not updating it. Discard them (git checkout -- .) or run Setup again.`);
  }

  const before = git('rev-parse', 'HEAD');
  log(`Updating: ${behind} new commit(s) on ${upstream}...`);
  git('merge', '--ff-only', upstream);
  const changed = git('diff', '--name-only', before, 'HEAD').split('\n').filter(Boolean);
  log(`Updated ${before.slice(0, 7)} -> ${git('rev-parse', '--short', 'HEAD')}: ${git('log', '--format=%s', `${before}..HEAD`).split('\n').join(' | ')}`);

  if (changed.some((f) => f === 'package.json' || f === 'package-lock.json')) {
    log('Packages changed -- installing (website)...');
    npmInstall(ROOT);
  }
  if (changed.some((f) => f.startsWith('discord-bot/package'))) {
    log('Packages changed -- installing (bot)...');
    npmInstall(path.join(ROOT, 'discord-bot'));
  }
  if (changed.includes('.env.local.enc')) {
    log('Note: the shared settings (.env.local.enc) changed. If the website can no longer reach the database, run: node scripts/setup-env.js --reset');
  }
  log('Restarting the website and the bot with the new code...');
  restartApps();
  log('Done.');
  process.exit(0); // run-updater.bat starts the (possibly updated) updater again
}

log(`Auto-update running: checking GitHub every ${EVERY_MS / 60000} minute(s).`);
const safeCheck = () => {
  try {
    check();
  } catch (err) {
    log(`Update failed: ${String(err.stderr || err.message).split('\n')[0]}`);
  }
};
setTimeout(safeCheck, 30 * 1000);
setInterval(safeCheck, EVERY_MS);
