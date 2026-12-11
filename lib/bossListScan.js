// Boss timers from the game itself: a screenshot of the in-game boss list
// ("Hotura · 31 m left") posted in the boss channel sets each listed boss's
// next spawn to the game's own countdown, instead of the logged kill time +
// the saved interval -- either of which can be off. Runs only on the PC bot
// (discord-bot/), like lib/caveOcrScan.js.
//
// Each boss timer stays "last killed + interval": the spawn from the list is
// stored as last_killed_at = spawn - interval, so the website, the spawn
// pings and the kill poll all keep working unchanged. When the boss's last
// logged kill is in this same cycle, the list also measures the real
// interval (spawn - kill) and corrects a saved interval that's off.
const { sql, ensureSchema } = require('./db');
const { readBossList } = require('./bossListOcr');
const { MARK_READING, MARK_REVIEW, MARK_SAVED, MARK_FAILED, discordApi, setMark } = require('./caveOcrReview');

const IMAGE_FILE = /\.(png|jpe?g|webp)$/i;
const MAX_SCREENSHOTS = 4;
const BOT_MARKS = [MARK_READING, MARK_REVIEW, MARK_SAVED, MARK_FAILED];

// Interval correction: only from a kill in this same cycle (the measured
// interval within this many minutes of the saved one -- a bigger gap means a
// kill wasn't logged, not a wrong interval), and only for a real difference
// (the list shows whole minutes and the post comes a little after the shot).
const INTERVAL_MAX_CHANGE_MIN = 60;
const INTERVAL_MIN_CHANGE_MIN = 2;
// A spawn ping already sent for a spawn this close to the new one counts as
// sent: moving the spawn a minute must not ping everyone a second time.
const SAME_SPAWN_MS = 15 * 60 * 1000;
// Matches EARLY_MARGIN_MS in lib/app.js and public/boss-timer-view.js.
const EARLY_MARGIN_MS = 3 * 60 * 1000;

const imageUrlsOf = (msg) =>
  (msg.attachments || [])
    .filter((a) => (a.content_type || '').startsWith('image/') || IMAGE_FILE.test(a.filename || ''))
    .map((a) => a.url)
    .slice(0, MAX_SCREENSHOTS);

const hasBotMark = (msg) => (msg.reactions || []).some((r) => r.me && BOT_MARKS.includes(r.emoji?.name));

function reply(channelId, messageId, content) {
  return discordApi(`/channels/${channelId}/messages`, {
    method: 'POST',
    body: { content, message_reference: { message_id: messageId, fail_if_not_exists: false }, allowed_mentions: { parse: [] } },
  });
}

// Saves one list row. Returns a line for the reply.
async function applyRow(row, boss, postedMs) {
  const spawnMs = Math.round(postedMs + row.minutesLeft * 60000);
  let interval = boss.interval_minutes;
  let intervalNote = '';

  const { rows: kills } = await sql`
    SELECT killed_at FROM boss_kill_history
    WHERE boss_id = ${boss.id} AND killed_at < ${new Date(spawnMs).toISOString()}
    ORDER BY killed_at DESC LIMIT 1
  `;
  if (kills.length && interval) {
    const measured = Math.round((spawnMs - new Date(kills[0].killed_at).getTime()) / 60000);
    const change = Math.abs(measured - interval);
    if (change >= INTERVAL_MIN_CHANGE_MIN && change <= INTERVAL_MAX_CHANGE_MIN) {
      intervalNote = ` · interval ${interval}m → **${measured}m**`;
      interval = measured;
    }
  }
  if (!interval) return `• **${boss.name}**: no respawn interval saved, skipped`;

  const lastKilledAt = new Date(spawnMs - interval * 60000).toISOString();
  const shownSpawnMs = spawnMs - EARLY_MARGIN_MS; // what the pings and the website count to
  const pinged = boss.notified_spawn_at && Math.abs(new Date(boss.notified_spawn_at).getTime() - shownSpawnMs) <= SAME_SPAWN_MS;
  await sql`
    UPDATE boss_timers SET
      last_killed_at = ${lastKilledAt},
      interval_minutes = ${interval},
      notified_spawn_at = ${pinged ? new Date(shownSpawnMs).toISOString() : boss.notified_spawn_at}
    WHERE id = ${boss.id}
  `;

  const oldSpawnMs = boss.last_killed_at && boss.interval_minutes ? new Date(boss.last_killed_at).getTime() + boss.interval_minutes * 60000 : null;
  const moved = oldSpawnMs === null ? '' : Math.round((spawnMs - oldSpawnMs) / 60000);
  const movedNote = moved === '' || moved === 0 ? '' : ` (${moved > 0 ? '+' : ''}${moved}m vs before)`;
  const unix = Math.floor(spawnMs / 1000);
  return `• **${boss.name}** spawns <t:${unix}:R> at <t:${unix}:t>${movedNote}${intervalNote}`;
}

/**
 * Reads a post's screenshots as the in-game boss list and sets the timers.
 * @param {object} msg  Discord REST-shaped message (see discord-bot/index.js toRest)
 * @returns {Promise<{ handled: boolean, result: string }>}
 *   handled: false when the screenshots aren't a boss list (the post is
 *   left to the cave attendance reader).
 */
async function scanBossListPost(msg) {
  if (msg.author?.bot) return { handled: false, result: 'bot message' };
  const urls = imageUrlsOf(msg);
  if (!urls.length) return { handled: false, result: 'no screenshots' };
  if (hasBotMark(msg)) return { handled: false, result: 'already handled (marked)' };

  await ensureSchema();
  // All bosses, not only interval ones: the reader sets lib/bosses.js's boss
  // names, which the loot-list reader uses next (lib/caveOcrScan.js).
  const { rows: bosses } = await sql`SELECT * FROM boss_timers`;
  if (!bosses.length) return { handled: false, result: 'no bosses' };

  const found = new Map(); // boss name -> row, first screenshot wins
  let isBossList = false;
  for (const url of urls) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`could not download a screenshot (${res.status})`);
    const read = await readBossList(Buffer.from(await res.arrayBuffer()), bosses);
    isBossList = isBossList || read.isBossList;
    for (const row of read.rows) if (!found.has(row.boss)) found.set(row.boss, row);
  }
  if (!isBossList) return { handled: false, result: 'not a boss list' };

  const channelId = msg.channel_id;
  if (!found.size) {
    await setMark(channelId, msg.id, MARK_FAILED).catch(() => {});
    await reply(channelId, msg.id, "❌ This looks like the game's boss list, but I couldn't match any boss on it to the Boss Timers list. Post it again, uncropped, with the boss names showing.").catch(() => {});
    return { handled: true, result: 'boss list, no boss matched' };
  }

  const postedMs = new Date(msg.timestamp).getTime();
  const lines = [];
  for (const row of found.values()) {
    const boss = bosses.find((b) => b.name === row.boss);
    if (boss.type !== 'interval') {
      lines.push(`• **${boss.name}**: spawns at a fixed time of day, left as it is`);
      continue;
    }
    lines.push(await applyRow(row, boss, postedMs));
  }
  await reply(channelId, msg.id, `⏱️ **Boss timers set from the game's list**\n${lines.join('\n')}`)
    .catch((err) => console.error('boss list: reply failed:', err.message));
  await setMark(channelId, msg.id, MARK_SAVED).catch(() => {});
  return { handled: true, result: `boss list: ${[...found.values()].map((r) => `${r.boss} ${Math.round(r.minutesLeft)}m`).join(', ')}` };
}

module.exports = { scanBossListPost };
