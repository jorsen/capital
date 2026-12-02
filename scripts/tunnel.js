// Gives the local website a public HTTPS address with a free Cloudflare
// quick tunnel (no account): https://<random-words>.trycloudflare.com. Only
// the host PC runs it (the one with the bot token), started hidden by
// scripts/start-hidden.vbs (scripts\run-tunnel.bat), logging to
// logs\tunnel.log.
//
// The address changes whenever the tunnel restarts, so each new one is
// published where people look for it:
//   - logs\public-url.txt (the bot shows it as its Discord status)
//   - the #cave-attendance channel topic ("🌐 Website: <link>" line)
//
// PUBLIC_TUNNEL=off in .env.local turns it off on a PC. With several host
// PCs, only the one holding the host lease (lib/hostLease.js) runs it.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'tools', 'cloudflared.exe');
const URL_FILE = path.join(ROOT, 'logs', 'public-url.txt'); // the tunnel's own link
const SHOW_FILE = path.join(ROOT, 'logs', 'public-address.txt'); // the address to tell people (fixed one when set up)
const DOWNLOAD = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';
const LOCAL = `http://localhost:${process.env.PORT || 3000}`;
const TOPIC_CHANNEL = process.env.DISCORD_PUBLIC_URL_CHANNEL_ID || process.env.DISCORD_CAVE_ATTENDANCE_CHANNEL_ID || '1494021948915585272';
const TOPIC_LINE = /^🌐 Website: .*$/m;
const log = (msg) => console.log(`[${new Date().toLocaleString()}] ${msg}`);

async function ensureCloudflared() {
  if (fs.existsSync(EXE)) return;
  log('Downloading cloudflared (Cloudflare\'s tunnel program, ~55 MB)...');
  fs.mkdirSync(path.dirname(EXE), { recursive: true });
  const res = await fetch(DOWNLOAD);
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  fs.writeFileSync(`${EXE}.part`, Buffer.from(await res.arrayBuffer()));
  fs.renameSync(`${EXE}.part`, EXE);
}

// Puts the link in the channel topic, replacing an older link line and
// keeping the rest of the topic. Best-effort: the link still works without it.
async function publishToDiscord(url) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) return;
  const api = `https://discord.com/api/v10/channels/${TOPIC_CHANNEL}`;
  const headers = { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' };
  try {
    const channel = await (await fetch(api, { headers })).json();
    const old = channel.topic || '';
    const line = `🌐 Website: ${url}`;
    const topic = TOPIC_LINE.test(old) ? old.replace(TOPIC_LINE, line) : (old ? `${old}\n${line}` : line);
    if (topic === old) return;
    const res = await fetch(api, { method: 'PATCH', headers, body: JSON.stringify({ topic: topic.slice(0, 1024) }) });
    log(res.ok ? `Link posted in the #${channel.name} topic.` : `Could not update the channel topic (${res.status}): ${await res.text()}`);
  } catch (err) {
    log(`Could not update the channel topic: ${err.message}`);
  }
}

// The fixed address https://nc-capital.pages.dev (cloudflare/) forwards to
// whatever link it has saved: send it each new one. The bot token is the
// proof (cloudflare/functions/[[path]].js checks it with Discord), so a host
// needs no Cloudflare account or login -- just the bot token it has anyway.
const FIXED_ADDRESS = 'https://nc-capital.pages.dev';
function fixedAddressId() {
  // The fixed address exists once cloudflare/ has been deployed (its KV id is filled in).
  try {
    return /id = "([0-9a-f]{32})"/.exec(fs.readFileSync(path.join(ROOT, 'cloudflare', 'wrangler.toml'), 'utf8'))?.[1] || null;
  } catch {
    return null; // no cloudflare/ folder
  }
}
async function publishToFixedAddress(url) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!fixedAddressId() || !token) return;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const res = await fetch(`${FIXED_ADDRESS}/__capital/tunnel`, {
        method: 'POST',
        headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
        signal: AbortSignal.timeout(30000),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) return log(`${FIXED_ADDRESS} now points here.`);
      if (res.status === 401 || res.status === 403 || res.status === 400) {
        return log(`Could not update ${FIXED_ADDRESS}: ${body.error || res.status} (check the bot token in .env.local).`);
      }
      log(`Could not update ${FIXED_ADDRESS} yet (${body.error || res.status}) -- retrying.`);
    } catch (err) {
      log(`Could not reach ${FIXED_ADDRESS} yet (${err.message}) -- retrying.`);
    }
    await new Promise((r) => setTimeout(r, attempt * 10000));
  }
}

(async () => {
  if (process.env.PUBLIC_TUNNEL === 'off') {
    log('Public link is off (PUBLIC_TUNNEL=off).');
    return setInterval(() => {}, 1 << 30); // stay idle; the loop would just restart it
  }
  // Only the host PC holding the lease (lib/hostLease.js) gives out the
  // public link; a second host PC waits here and takes over if it goes away.
  let child = null;
  await require('../lib/hostLease').holdHostLease({
    log,
    onLost: () => {
      child?.removeAllListeners('exit');
      child?.kill();
      try { fs.unlinkSync(URL_FILE); } catch { /* already gone */ }
      process.exit(1); // run-tunnel.bat starts it again, on standby
    },
  });
  await ensureCloudflared();
  fs.mkdirSync(path.dirname(URL_FILE), { recursive: true });
  log(`Starting the tunnel to ${LOCAL}...`);
  child = spawn(EXE, ['tunnel', '--no-autoupdate', '--url', LOCAL], { cwd: ROOT, windowsHide: true });
  let found = false;
  const onOutput = (chunk) => {
    const text = chunk.toString();
    process.stdout.write(text.replace(/^/gm, '  '));
    const m = !found && /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text);
    if (m) {
      found = true;
      fs.writeFileSync(URL_FILE, `${m[0]}\n`);
      log(`PUBLIC LINK: ${m[0]}`);
      publishToFixedAddress(m[0]);
      const shown = fixedAddressId() ? FIXED_ADDRESS : m[0];
      fs.writeFileSync(SHOW_FILE, `${shown}\n`);
      publishToDiscord(shown);
    }
  };
  child.stdout.on('data', onOutput);
  child.stderr.on('data', onOutput);
  child.on('exit', (code) => {
    log(`The tunnel stopped (code ${code}).`);
    try { fs.unlinkSync(URL_FILE); } catch { /* already gone */ }
    // The fixed address stays valid (it shows an "offline" page meanwhile);
    // a bare tunnel link is gone for good.
    if (!fixedAddressId()) try { fs.unlinkSync(SHOW_FILE); } catch { /* already gone */ }
    process.exit(1); // run-tunnel.bat starts it again
  });
  const stop = () => { child.kill(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
})().catch((err) => {
  log(`Tunnel failed: ${err.message}`);
  process.exit(1);
});
