// Boss "spawning soon" pings from Cloudflare, so they go out even when no
// host PC is on. A Cron Trigger runs this every minute; a ping due within
// the next minute is waited for and posted at its exact time.
//
// The host PC's bot does the same (lib/app.js notify-spawns, called from
// discord-bot/index.js). Both claim a ping in the database before posting,
// so whichever gets there first posts it and the other skips: never twice.
//
// Deploy / settings: see README.md in this folder.
import { neon } from '@neondatabase/serverless';

// Same as lib/app.js and public/boss-timer-view.js: the spawn shown on the
// website is biased 3 minutes early.
const EARLY_MARGIN_MS = 3 * 60 * 1000;
// Pings due within this long are waited for in this run; later ones are
// left to the next minute's run.
const WAIT_LIMIT_MS = 58 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(run(env));
  },
  async fetch() {
    return new Response('Capital Records spawn pings: running on a schedule.\n', { headers: { 'content-type': 'text/plain' } });
  },
};

async function run(env) {
  if (env.NOTIFY_SPAWNS === 'off') return;
  const sql = neon(env.DATABASE_URL);
  const bosses = await sql`
    SELECT id, name, interval_minutes, last_killed_at, notified_spawn_at, notify_lead_minutes
    FROM boss_timers WHERE type = 'interval' AND last_killed_at IS NOT NULL AND interval_minutes IS NOT NULL
  `;
  const now = Date.now();
  const due = [];
  for (const boss of bosses) {
    const spawnMs = new Date(boss.last_killed_at).getTime() + boss.interval_minutes * 60000 - EARLY_MARGIN_MS;
    if (spawnMs <= now) continue;
    if (boss.notified_spawn_at && new Date(boss.notified_spawn_at).getTime() === spawnMs) continue;
    const pingMs = spawnMs - (boss.notify_lead_minutes || 5) * 60 * 1000;
    if (pingMs - now > WAIT_LIMIT_MS) continue;
    due.push({ boss, spawnMs, wait: Math.max(0, pingMs - now) });
  }
  await Promise.all(due.map(async ({ boss, spawnMs, wait }) => {
    if (wait) await sleep(wait);
    try {
      await ping(sql, env, boss, spawnMs);
    } catch (err) {
      console.error(`spawn ping failed: ${boss.name}: ${err.message}`);
    }
  }));
}

async function ping(sql, env, boss, spawnMs) {
  const spawnIso = new Date(spawnMs).toISOString();
  // Claimed first (see the top of this file). Also only if the boss wasn't
  // killed again while this run waited: then its spawn time moved.
  const claimed = await sql`
    UPDATE boss_timers SET notified_spawn_at = ${spawnIso}
    WHERE id = ${boss.id} AND notified_spawn_at IS DISTINCT FROM ${spawnIso}::timestamptz
      AND last_killed_at = ${new Date(boss.last_killed_at).toISOString()}::timestamptz
    RETURNING id
  `;
  if (!claimed.length) return;
  const unix = Math.floor(spawnMs / 1000);
  // No retry on failure: a retried POST can double-ping @everyone. The
  // claim is released instead, and the next run (or the host PC) tries again.
  let res;
  try {
    res = await fetch(`https://discord.com/api/v10/channels/${env.DISCORD_BOSS_CHANNEL_ID}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: `@everyone ⏰ **${boss.name}** spawns <t:${unix}:R> (at <t:${unix}:t>)!` }),
    });
  } catch (err) {
    res = { ok: false, status: 0, text: async () => err.message };
  }
  if (!res.ok) {
    await sql`
      UPDATE boss_timers SET notified_spawn_at = ${boss.notified_spawn_at}
      WHERE id = ${boss.id} AND notified_spawn_at = ${spawnIso}::timestamptz
    `;
    throw new Error(`Discord ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  console.log(`pinged ${boss.name} (spawn ${spawnIso})`);
}
