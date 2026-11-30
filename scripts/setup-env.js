// Interactive setup for .env.local (called by install.bat): asks for the live
// database URL and the Discord bot token, generates a SESSION_SECRET, keeps
// any other lines already in the file, then tests both connections.
//
//   node scripts/setup-env.js            # ask only for what's missing
//   node scripts/setup-env.js --reset    # ask for everything again
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

const ENV_FILE = path.join(__dirname, '..', '.env.local');
const RESET = process.argv.includes('--reset');

function readEnv() {
  const lines = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/) : [];
  const values = {};
  for (const line of lines) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m) values[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
  return { lines, values };
}

function writeEnv(lines, updates) {
  const done = new Set();
  // A null value removes that setting (e.g. the bot token on a PC that
  // stops being the host).
  const out = lines.flatMap((line) => {
    const m = /^\s*([A-Z0-9_]+)\s*=/.exec(line);
    if (m && m[1] in updates) {
      done.add(m[1]);
      return updates[m[1]] === null ? [] : [`${m[1]}=${updates[m[1]]}`];
    }
    return [line];
  });
  if (!lines.length) {
    out.push('# Local settings for Capital Records (website + Discord bot). Never commit or share this file.');
    out.push('# DATABASE_URL is the LIVE database: changes made locally change the real data.');
  }
  for (const [k, v] of Object.entries(updates)) if (!done.has(k) && v !== null) out.push(`${k}=${v}`);
  fs.writeFileSync(ENV_FILE, `${out.join('\n').replace(/\n+$/, '')}\n`);
}

// Made on first question, so the passphrase prompt (its own reader) can run first.
let rl = null;
const ask = (q) => new Promise((resolve) => {
  rl = rl || readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question(q, (a) => resolve(a.trim()));
});

async function askUntil(question, valid, { optional = false } = {}) {
  for (;;) {
    const answer = await ask(question);
    if (!answer && optional) return '';
    if (valid(answer)) return answer;
    console.log('  That doesn\'t look right -- please paste it again.');
  }
}

async function testDatabase(url) {
  process.env.DATABASE_URL = url;
  const { sql } = require('../lib/db');
  const { rows } = await sql`SELECT (SELECT COUNT(*) FROM members) AS members, (SELECT COUNT(*) FROM cave_sessions) AS caves`;
  return rows[0];
}

async function testBot(token) {
  const res = await fetch('https://discord.com/api/v10/users/@me', { headers: { Authorization: `Bot ${token}` } });
  if (!res.ok) throw new Error(`Discord answered ${res.status}`);
  return (await res.json()).username;
}

(async () => {
  const { lines, values } = readEnv();
  const updates = {};

  console.log('\n=== Capital Records settings (.env.local) ===\n');

  // The shared settings committed in encrypted form (scripts/env-secret.js):
  // one passphrase instead of pasting the database URL.
  const { unlockShared, ENC_FILE } = require('./env-secret');
  if ((RESET || !values.DATABASE_URL) && fs.existsSync(ENC_FILE)) {
    try {
      const shared = await unlockShared();
      Object.assign(updates, shared);
      console.log(`Shared settings unlocked (${Object.keys(shared).join(', ')}).`);
    } catch (err) {
      console.log(`Could not unlock the shared settings (${err.message}) -- enter the database URL instead.`);
    }
  }

  if (updates.DATABASE_URL) {
    // from the shared settings
  } else if (RESET || !values.DATABASE_URL) {
    console.log('Live database URL: Vercel -> capital -> Storage (or Neon -> Connect), the "postgresql://..." one.');
    updates.DATABASE_URL = await askUntil('DATABASE_URL: ', (v) => /^postgres(ql)?:\/\/\S+$/.test(v));
  } else {
    console.log('DATABASE_URL: already set.');
  }

  // The installer (scripts/setup.ps1) passes its answer in SETUP_BOT_TOKEN:
  // a token makes this PC the host, "none" makes it a plain website PC.
  const given = process.env.SETUP_BOT_TOKEN;
  if (given !== undefined) {
    if (given && given !== 'none') updates.DISCORD_BOT_TOKEN = given;
    else if (values.DISCORD_BOT_TOKEN) updates.DISCORD_BOT_TOKEN = null; // stop being the host
  } else if (updates.DISCORD_BOT_TOKEN) {
    // from the shared settings
  } else if (RESET || !values.DISCORD_BOT_TOKEN) {
    console.log('\nDiscord bot token -- ONLY on the one PC that runs the screenshot bot.');
    console.log('On every other PC just press Enter (the website works without it; two bots would answer every post twice).');
    const token = await askUntil('DISCORD_BOT_TOKEN: ', (v) => /^[\w-]+\.[\w-]+\.[\w-]+$/.test(v), { optional: true });
    if (token) updates.DISCORD_BOT_TOKEN = token;
  } else {
    console.log('DISCORD_BOT_TOKEN: already set.');
  }

  if (!values.SESSION_SECRET) updates.SESSION_SECRET = crypto.randomBytes(32).toString('hex');

  // The bot's PC also runs the scheduled jobs (discord-bot/index.js), which
  // need the Discord server and channel ids -- not secret, so filled in here.
  if (updates.DISCORD_BOT_TOKEN || (values.DISCORD_BOT_TOKEN && updates.DISCORD_BOT_TOKEN !== null)) {
    const DISCORD_IDS = {
      DISCORD_GUILD_ID: '1494021947388989572', // SOVEREIGN server
      DISCORD_BOSS_CHANNEL_ID: '1494021948915585272', // #cave-attendance
      DISCORD_CAVE_ATTENDANCE_CHANNEL_ID: '1494021948915585272',
    };
    for (const [k, v] of Object.entries(DISCORD_IDS)) if (!values[k]) updates[k] = v;
  }

  if (rl) rl.close();
  if (Object.keys(updates).length) {
    writeEnv(lines, updates);
    console.log(`\nSaved to ${ENV_FILE}`);
  }

  const env = { ...values, ...updates };
  let ok = true;
  try {
    const r = await testDatabase(env.DATABASE_URL);
    console.log(`Database: OK (${r.members} members, ${r.caves} cave sessions).`);
  } catch (err) {
    ok = false;
    console.log(`Database: FAILED -- ${err.message}\n  Run install.bat again and re-enter it (node scripts/setup-env.js --reset).`);
  }
  if (env.DISCORD_BOT_TOKEN) {
    try {
      console.log(`Discord bot: OK (logged in as ${await testBot(env.DISCORD_BOT_TOKEN)}).`);
    } catch (err) {
      ok = false;
      console.log(`Discord bot: FAILED -- ${err.message}. Check the token (node scripts/setup-env.js --reset).`);
    }
  }
  process.exitCode = ok ? 0 : 1;
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
