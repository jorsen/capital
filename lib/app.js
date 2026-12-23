const express = require('express');
const cookie = require('cookie');
const path = require('path');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const { sql, ensureSchema, getClasses, SLOTS, hashPassword, verifyPassword } = require('./db');
const { verifyDiscordRequest, handleInteraction, registerCommands } = require('./discord');
const { recordPayload, redrawRecord, refreshRecord, redrawStaleRecords, setRecordMessage } = require('./caveOcrReview');
const { renameMember } = require('./memberRename');
const ICON_MANIFEST = require('./icon-manifest');
const {
  matchBossByRunName,
  matchBossByLastWord,
  BOSS_CHAT_TIMEZONE_OFFSET_MINUTES,
  parseTimeOfDeathMessage,
  formatPhTime,
  escapeRegex,
  matchMemberForToken,
  extractNameTokens,
  extractDateFromText,
} = require('./caveText');

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

const AUTH_COOKIE = 'crAuth';
const AUTH_COOKIE_MAX_AGE = 30 * 24 * 60 * 60; // seconds

// Cookie payload is "<userId>.<hmac(userId)>" — the signature just proves
// the userId wasn't tampered with client-side; the actual role/username
// always comes fresh from the users table so a role change or deletion
// takes effect on the user's very next request.
function signUserId(userId) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(userId).digest('hex');
}

function setAuthCookie(res, userId) {
  const token = `${userId}.${signUserId(userId)}`;
  res.setHeader(
    'Set-Cookie',
    cookie.serialize(AUTH_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: !!process.env.VERCEL,
      maxAge: AUTH_COOKIE_MAX_AGE,
      path: '/',
    })
  );
}

function clearAuthCookie(res) {
  res.setHeader(
    'Set-Cookie',
    cookie.serialize(AUTH_COOKIE, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure: !!process.env.VERCEL,
      maxAge: 0,
      path: '/',
    })
  );
}

// Resolves the signed cookie to a live user row ({id, username, role}) or
// null. Fails closed (treated as logged-out) on a bad/missing/tampered
// cookie, an unknown user, or a database error — mutating routes need the
// database anyway, so degrading to "viewer" during an outage doesn't open
// up anything that wasn't already unusable.
async function getCurrentUser(req) {
  const cookies = cookie.parse(req.headers.cookie || '');
  const token = cookies[AUTH_COOKIE] || '';
  const dotIndex = token.indexOf('.');
  if (dotIndex === -1) return null;
  const userId = token.slice(0, dotIndex);
  const signature = token.slice(dotIndex + 1);

  const expectedBuf = Buffer.from(signUserId(userId));
  const providedBuf = Buffer.from(signature);
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  // Every request needs this lookup, and each database round trip is
  // ~200ms+ from the guild's side of the world (the database is in US East),
  // so a looked-up user is reused for a few seconds. A role change or
  // deletion made through this server clears it at once (clearUserCache);
  // one made elsewhere takes effect within USER_CACHE_MS.
  const cached = userCache.get(userId);
  if (cached && cached.until > Date.now()) return cached.user;
  try {
    await ensureSchema();
    const { rows } = await sql`SELECT id, username, role FROM users WHERE id = ${userId}`;
    const user = rows[0] || null;
    userCache.set(userId, { user, until: Date.now() + USER_CACHE_MS });
    return user;
  } catch (err) {
    return null;
  }
}
const USER_CACHE_MS = 10000;
const userCache = new Map();
function clearUserCache() {
  userCache.clear();
}

function canEdit(user) {
  return !!user && (user.role === 'admin' || user.role === 'editor');
}

function isAdminUser(user) {
  return !!user && user.role === 'admin';
}

// Records one row per mutating action for the Activity Log page. `before`/
// `after` are optional plain-object snapshots of the affected record (e.g.
// the row before an UPDATE and the row returned by its RETURNING clause) —
// omit either when there's nothing meaningful to show (e.g. on create,
// there's no "before"). Never throws — a logging failure should not take
// down the action it's describing, so errors are swallowed after a console
// warning.
async function logActivity(req, { action, entityType, entityId, description, user: explicitUser, before, after }) {
  const user = explicitUser || req.currentUser;
  if (!user) return;
  try {
    await sql`
      INSERT INTO activity_log (id, user_id, username, role, action, entity_type, entity_id, description, before_data, after_data)
      VALUES (
        ${crypto.randomUUID()}, ${user.id}, ${user.username}, ${user.role}, ${action}, ${entityType}, ${entityId ?? null}, ${description},
        ${before !== undefined ? JSON.stringify(before) : null},
        ${after !== undefined ? JSON.stringify(after) : null}
      )
    `;
  } catch (err) {
    console.error('logActivity failed', err);
  }
}

async function withSchema(req, res, next) {
  try {
    await ensureSchema();
    next();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'database unavailable' });
  }
}

// Resolves member ids to display names (matching memberDisplayName() on the
// frontend) for activity-log before/after snapshots — a raw UUID means
// nothing to a human reading the Activity Log's Changes column. Falls back
// to the id itself for one that's since been deleted, rather than dropping
// it silently.
async function memberNamesForIds(ids) {
  if (!ids || !ids.length) return [];
  const { rows } = await sql`SELECT id, name, alias FROM members WHERE id = ANY(${ids}::uuid[])`;
  const byId = new Map(rows.map((r) => [r.id, r.alias ? `${r.name} (${r.alias})` : r.name]));
  return ids.map((id) => byId.get(id) || id);
}

async function fetchGrowthByMemberIds(memberIds) {
  if (memberIds.length === 0) return new Map();
  const { rows } = await sql`
    SELECT id, member_id, date, rate, note
    FROM growth_entries
    WHERE member_id = ANY(${memberIds}::uuid[])
    ORDER BY date ASC
  `;
  const map = new Map();
  for (const row of rows) {
    const entry = { id: row.id, date: row.date, rate: Number(row.rate), note: row.note };
    if (!map.has(row.member_id)) map.set(row.member_id, []);
    map.get(row.member_id).push(entry);
  }
  return map;
}

async function serializeMember(row) {
  const growthMap = await fetchGrowthByMemberIds([row.id]);
  return {
    id: row.id,
    name: row.name,
    alias: row.alias,
    className: row.class_name,
    notes: row.notes,
    roster: row.roster || 'capital',
    guild: row.guild || '',
    createdAt: row.created_at,
    growth: growthMap.get(row.id) || [],
  };
}

async function fetchLootRecords(sessionIds) {
  if (sessionIds.length === 0) return new Map();
  const { rows } = await sql`
    SELECT id, session_id, recipient_id, recipient_name, item, quantity, notes, via_raffle, excluded_from_raffle, sent, via_reservation, created_at
    FROM loot_records
    WHERE session_id = ANY(${sessionIds}::uuid[])
    ORDER BY created_at ASC
  `;
  const map = new Map();
  for (const row of rows) {
    const record = {
      id: row.id,
      recipientId: row.recipient_id,
      recipientName: row.recipient_name,
      item: row.item,
      quantity: Number(row.quantity),
      notes: row.notes,
      viaRaffle: row.via_raffle,
      excludedFromRaffle: row.excluded_from_raffle,
      sent: row.sent,
      viaReservation: row.via_reservation,
      createdAt: row.created_at,
    };
    if (!map.has(row.session_id)) map.set(row.session_id, []);
    map.get(row.session_id).push(record);
  }
  return map;
}

function lootRecordSnapshot(row) {
  return {
    recipientName: row.recipient_name || null,
    item: row.item,
    quantity: Number(row.quantity),
    notes: row.notes,
    viaRaffle: row.via_raffle,
    excludedFromRaffle: row.excluded_from_raffle,
    sent: row.sent,
    viaReservation: row.via_reservation,
  };
}

function serializeLootSession(row, records) {
  return {
    id: row.id,
    date: row.date,
    run: row.run,
    notes: row.notes,
    absentees: row.absentees || [],
    raffleLog: row.raffle_log || [],
    createdAt: row.created_at,
    records: records || [],
    attendanceSubmittedAt: row.attendance_submitted_at,
    bossId: row.boss_id,
    bossConfirmedAt: row.boss_confirmed_at,
    bossConfirmedBy: row.boss_confirmed_by,
  };
}

async function fetchCaveRecords(sessionIds) {
  if (sessionIds.length === 0) return new Map();
  const { rows } = await sql`
    SELECT id, session_id, item, quantity, notes, sold_price, buyer, created_at
    FROM cave_records
    WHERE session_id = ANY(${sessionIds}::uuid[])
    ORDER BY created_at ASC
  `;
  const map = new Map();
  for (const row of rows) {
    const record = {
      id: row.id,
      item: row.item,
      quantity: Number(row.quantity),
      notes: row.notes,
      soldPrice: Number(row.sold_price),
      buyer: row.buyer,
      createdAt: row.created_at,
    };
    if (!map.has(row.session_id)) map.set(row.session_id, []);
    map.get(row.session_id).push(record);
  }
  return map;
}

function caveRecordSnapshot(row) {
  return {
    item: row.item,
    quantity: Number(row.quantity),
    notes: row.notes,
    soldPrice: Number(row.sold_price),
    buyer: row.buyer,
  };
}

function serializeCaveSession(row, records) {
  return {
    id: row.id,
    date: row.date,
    run: row.run,
    notes: row.notes,
    attendees: row.attendees || [],
    createdAt: row.created_at,
    killedAt: row.killed_at || null,
    records: records || [],
  };
}

async function fetchWorldDungeonRecords(sessionIds) {
  if (sessionIds.length === 0) return new Map();
  const { rows } = await sql`
    SELECT id, session_id, item, quantity, notes, sold_price, buyer, created_at
    FROM world_dungeon_records
    WHERE session_id = ANY(${sessionIds}::uuid[])
    ORDER BY created_at ASC
  `;
  const map = new Map();
  for (const row of rows) {
    const record = {
      id: row.id,
      item: row.item,
      quantity: Number(row.quantity),
      notes: row.notes,
      soldPrice: Number(row.sold_price),
      buyer: row.buyer,
      createdAt: row.created_at,
    };
    if (!map.has(row.session_id)) map.set(row.session_id, []);
    map.get(row.session_id).push(record);
  }
  return map;
}

function worldDungeonRecordSnapshot(row) {
  return {
    item: row.item,
    quantity: Number(row.quantity),
    notes: row.notes,
    soldPrice: Number(row.sold_price),
    buyer: row.buyer,
  };
}

function serializeWorldDungeonSession(row, records) {
  return {
    id: row.id,
    date: row.date,
    run: row.run,
    notes: row.notes,
    attendees: row.attendees || [],
    diamondReward: Number(row.diamond_reward),
    createdAt: row.created_at,
    records: records || [],
  };
}

// Rewrites every cave log's boss name to its exact Boss Timers spelling
// ("frenzied tigdal" -> "Frenzied Tigdal"), so the Attendance Log, reports
// and salary all group one boss under one name. Runs whenever a boss is
// added or renamed, which is also what fixes logs saved under an old name.
// Leaves names that match no boss untouched rather than guessing.
async function normalizeCaveBossNames() {
  const [{ rows: bosses }, { rows: runs }] = await Promise.all([
    sql`SELECT name FROM boss_timers`,
    sql`SELECT DISTINCT run FROM cave_sessions`,
  ]);
  const known = new Set(bosses.map((b) => b.name));
  for (const { run } of runs) {
    if (!run || known.has(run)) continue;
    const match = matchBossByRunName(run, bosses);
    if (match) await sql`UPDATE cave_sessions SET run = ${match.name} WHERE run = ${run}`;
  }
}

// Regular Discord message content has no color/animation markdown at all --
// a static ```ansi code block can color text, but Discord only renders that
// as a flat color, never glowing or animated. An actual animated/glowing
// effect needs a real image; a pre-rendered looping GIF (rainbow-cycling,
// pulsing glow -- see public/discord-assets/thank-you-hardwork.gif) embedded
// by URL is something Discord's client will genuinely animate, which plain
// message text never can.
const SITE_BASE_URL = process.env.SITE_BASE_URL || 'https://capital-records.vercel.app';
const THANK_YOU_GIF_URL = `${SITE_BASE_URL}/discord-assets/thank-you-hardwork.gif`;

// Discord's REST API rate-limits per route — a handful of requests per
// couple of seconds for most channel endpoints — which a tight pagination
// loop (scanning many pages of message history back-to-back) or a burst of
// several confirmation replies in one sync run can trip well before
// anything looks obviously wrong. Retries on 429 using the retry_after
// Discord itself reports, instead of letting the whole scan/cleanup fail
// outright over one transient limit.
async function discordFetch(url, options, retriesLeft = 3) {
  const res = await fetch(url, options);
  if (res.status === 429 && retriesLeft > 0) {
    const body = await res.clone().json().catch(() => ({}));
    const retryAfterMs = Math.ceil((body.retry_after || 1) * 1000) + 150;
    await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
    return discordFetch(url, options, retriesLeft - 1);
  }
  return res;
}

// Discord snowflake IDs encode a timestamp in their high bits — this lets us
// use a synthetic ID as a before/after cursor for a specific instant even
// though no message with that exact ID exists.
const DISCORD_EPOCH_MS = 1420070400000n;
function snowflakeForTimestamp(ms) {
  return ((BigInt(Math.floor(ms)) - DISCORD_EPOCH_MS) << 22n).toString();
}

const app = express();
app.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);

// Data is never served from a browser cache: an edit on one page (e.g. a
// member on Capital Members) must show on every other page (Knight
// Members) the next time it loads.
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

app.post('/api/discord/interactions', async (req, res) => {
  const valid = await verifyDiscordRequest(req);
  if (!valid) return res.status(401).send('invalid request signature');
  try {
    const result = await handleInteraction(req.body);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.json({
      type: 4,
      data: { content: 'Something went wrong handling that command.', flags: 64 },
    });
  }
});

// Scans a configured Discord channel for boss-kill mentions and restarts
// the matching interval-type boss timer(s). Outside the cookie-auth gate
// (below) so it can be triggered by Vercel Cron or an external scheduler —
// protected by its own CRON_SECRET bearer check instead, when configured.
app.all('/api/discord/poll-boss-kills', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const channelId = process.env.DISCORD_BOSS_CHANNEL_ID;
  const botToken = process.env.DISCORD_BOT_TOKEN;
  if (!channelId || !botToken) {
    return res.json({ skipped: true, reason: 'DISCORD_BOSS_CHANNEL_ID or DISCORD_BOT_TOKEN not configured' });
  }

  try {
    await ensureSchema();

    const { rows: stateRows } = await sql`SELECT last_message_id FROM boss_kill_poll_state WHERE id = 1`;
    const lastId = stateRows[0]?.last_message_id;

    const url = new URL(`https://discord.com/api/v10/channels/${channelId}/messages`);
    url.searchParams.set('limit', '100');
    if (lastId) url.searchParams.set('after', lastId);

    const discordRes = await discordFetch(url, { headers: { Authorization: `Bot ${botToken}` } });
    if (!discordRes.ok) {
      const details = await discordRes.text();
      return res.status(502).json({ error: 'discord fetch failed', details });
    }
    // The API always returns newest-first regardless of the after/before
    // param used. Advance the cursor off the raw (unfiltered) newest id so a
    // quiet-channel gap doesn't get re-fetched forever, but only match kills
    // within the last 12 hours so a poll never restarts a timer off a stale
    // mention sitting further back in a since-idle cursor window. Bot
    // messages (including our own "spawns in about 10 minutes!" pings, which
    // literally contain the boss's name) are excluded so this poll never
    // mistakes its own notification for a real kill confirmation.
    const rawMessages = await discordRes.json();
    const newestRawId = rawMessages[0]?.id;
    const twelveHoursAgo = Date.now() - 12 * 60 * 60 * 1000;
    const messages = rawMessages
      .filter((msg) => !msg.author?.bot)
      .filter((msg) => new Date(msg.timestamp).getTime() >= twelveHoursAgo)
      .reverse();

    const { rows: bosses } = await sql`SELECT id, name, last_killed_at, interval_minutes FROM boss_timers WHERE type = 'interval'`;
    const existingLastKilledAt = new Map(bosses.map((b) => [b.id, b.last_killed_at]));

    // Guards against ever logging (or Discord-confirming) the same message
    // twice -- the poll cursor below is the normal defense against
    // reprocessing, but this covers it too if that cursor save ever fails
    // to land, or two poll runs happen to overlap.
    const { rows: alreadyLoggedRows } = await sql`
      SELECT message_id FROM boss_kill_history WHERE message_id = ANY(${messages.map((m) => m.id)})
    `;
    const alreadyLoggedMessageIds = new Set(alreadyLoggedRows.map((r) => r.message_id));

    // Log every matching message to history (so who-posted-what stays
    // auditable even if several mentions show up in one poll window), but
    // only the most recent kill per boss actually restarts that boss's
    // timer — messages aren't guaranteed to be processed in kill-time order
    // (an explicit Time-of-Death message can name an instant earlier than a
    // generic mention processed right before it), so track the max rather
    // than just whatever was seen last.
    const killedAtByBossId = new Map();
    const setIfNewer = (bossId, killedAt) => {
      const current = killedAtByBossId.get(bossId);
      if (!current || new Date(killedAt).getTime() > new Date(current).getTime()) {
        killedAtByBossId.set(bossId, killedAt);
      }
    };
    for (const msg of messages) {
      const author = msg.author?.global_name || msg.author?.username || null;

      // Prefer an explicit "Boss: X / Time of Death: Y" message — it names
      // the actual kill instant instead of assuming it's whenever the
      // message happened to get posted. Falls through to the generic
      // substring scan below if the message doesn't use that format, or
      // names a boss that doesn't match any configured timer.
      const explicit = parseTimeOfDeathMessage(msg.content, msg.timestamp);
      const explicitBoss = explicit && matchBossByRunName(explicit.bossName, bosses);
      if (explicit && explicitBoss) {
        // Already logged (and confirmed) this exact message on a previous
        // run -- still lets it count toward setIfNewer so this boss's
        // timer reflects it, but never re-inserts history or re-posts the
        // Discord confirmation for it.
        if (alreadyLoggedMessageIds.has(msg.id)) {
          setIfNewer(explicitBoss.id, explicit.killedAt);
          continue;
        }
        setIfNewer(explicitBoss.id, explicit.killedAt);
        await sql`
          INSERT INTO boss_kill_history (id, boss_id, boss_name, killed_at, source, discord_author, message_id)
          VALUES (${crypto.randomUUID()}, ${explicitBoss.id}, ${explicitBoss.name}, ${explicit.killedAt}, 'discord', ${author}, ${msg.id})
        `;

        // No Discord confirmation posted from here on purpose -- an explicit
        // "Boss: X / Time of Death: Y" message is also exactly what the cave
        // attendance poller watches for on the same channel, and it already
        // posts its own "✅ Logged Successfully" reply (with matched
        // attendees) for this same message. Posting a second one here isn't
        // a race or a duplicate bug, it's two independent systems both
        // reacting to one message -- confirmed by boss_kill_history and
        // cave_sessions rows landing within the same second of each other
        // for the same kill. This branch only needs to update the respawn
        // timer; the human-facing confirmation is the other poller's job.
        continue;
      }

      if (alreadyLoggedMessageIds.has(msg.id)) continue;
      // The boss the post names: its full name, or else the boss's own name
      // alone ("Gatphillian", "tigdal") -- the way posts usually name it, and
      // the way the cave attendance sync reads it. Only the full name used
      // to count, so most posts never moved a timer.
      const content = msg.content || '';
      const fullNames = bosses.filter((b) => content.toLowerCase().includes(b.name.toLowerCase()));
      const named = fullNames.length ? fullNames : [matchBossByLastWord(content, bosses)].filter(Boolean);
      for (const boss of named) {
        // No "Time of Death:" in the post: the kill was at (or just before)
        // the post. A boss can't be killed before it spawns, so this only
        // counts when the post comes after the boss's predicted spawn: an
        // older kill posted late (old screenshots) never moves the timer, but
        // a real one -- typed list or screenshot post -- always does. (Posts
        // with screenshots used to be skipped altogether, so such kills never
        // reached the timer and its spawn pings stopped.)
        const last = existingLastKilledAt.get(boss.id);
        const spawnMs = last && boss.interval_minutes ? new Date(last).getTime() + boss.interval_minutes * 60000 - EARLY_MARGIN_MS : null;
        if (spawnMs && new Date(msg.timestamp).getTime() < spawnMs) continue;
        setIfNewer(boss.id, msg.timestamp);
        await sql`
          INSERT INTO boss_kill_history (id, boss_id, boss_name, killed_at, source, discord_author, message_id)
          VALUES (${crypto.randomUUID()}, ${boss.id}, ${boss.name}, ${msg.timestamp}, 'discord', ${author}, ${msg.id})
        `;
      }
    }

    // Only advance a boss's timer forward — a message surfaced by this poll
    // (e.g. an older mention caught by the 12-hour window, or a delayed
    // Discord post) must never roll last_killed_at backwards past a kill
    // that's already recorded, including one set by a manual correction.
    for (const [bossId, killedAt] of killedAtByBossId) {
      const existing = existingLastKilledAt.get(bossId);
      if (existing && new Date(existing).getTime() >= new Date(killedAt).getTime()) continue;
      await sql`UPDATE boss_timers SET last_killed_at = ${killedAt} WHERE id = ${bossId}`;
    }

    if (newestRawId) {
      await sql`
        INSERT INTO boss_kill_poll_state (id, last_message_id, updated_at) VALUES (1, ${newestRawId}, now())
        ON CONFLICT (id) DO UPDATE SET last_message_id = ${newestRawId}, updated_at = now()
      `;
    }

    res.json({ scanned: messages.length, matchedBosses: Array.from(killedAtByBossId.keys()) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'database unavailable' });
  }
});

// Posts a "spawning soon" Discord message for any interval-type boss whose
// next spawn falls within its own configured notify_lead_minutes (see
// validateNotifyLeadMinutes / boss_timers.notify_lead_minutes — defaults to
// 5). The bot calls it every minute and again at the exact nextPingAt it
// returns, so a ping goes out on time, not up to a minute late.

// Matches boss-timer-view.js's EARLY_MARGIN_MS — biases the effective spawn
// instant a few minutes early, since arriving late risks losing the boss to
// a rival guild while arriving early just costs a short wait.
const EARLY_MARGIN_MS = 3 * 60 * 1000;

// Meant to be hit by an external scheduler a few minutes ahead of a
// heavier cron (boss spawn notify, boss kill / cave attendance polling) so
// Neon's compute has already spun back up by the time that real job's
// query lands, instead of that job eating a cold-start on top of its own
// work. Does nothing but touch the database -- same CRON_SECRET gate as
// the jobs it's warming up for, so it can't be used to spam anything else.
app.all('/api/warmup', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  try {
    await ensureSchema();
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'database unavailable' });
  }
});

// What code this server runs, for the version label at the bottom-right of
// every page: the package version plus the git commit (on Vercel, the
// commit it deployed). Worked out once at startup -- the auto-updater
// restarts the server after pulling, so it's always current.
const APP_VERSION = (() => {
  const { version } = require('../package.json');
  let commit = (process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7);
  let date = null;
  if (!commit) {
    try {
      const { execFileSync } = require('child_process');
      const git = (...args) => execFileSync('git', args, { cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
      commit = git('rev-parse', '--short=7', 'HEAD');
      date = git('log', '-1', '--format=%cI');
    } catch {
      commit = null; // no git here (e.g. a copied folder)
    }
  }
  return { version, commit, date };
})();
app.get('/api/version', (req, res) => {
  res.json(APP_VERSION);
});

app.all('/api/discord/notify-spawns', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const channelId = process.env.DISCORD_BOSS_CHANNEL_ID;
  const botToken = process.env.DISCORD_BOT_TOKEN;
  if (!channelId || !botToken) {
    return res.json({ skipped: true, reason: 'DISCORD_BOSS_CHANNEL_ID or DISCORD_BOT_TOKEN not configured' });
  }

  try {
    await ensureSchema();

    const { rows: bosses } = await sql`
      SELECT * FROM boss_timers WHERE type = 'interval' AND last_killed_at IS NOT NULL
    `;

    const now = Date.now();
    const notified = [];
    // The next ping still to come, so the bot can call back at that exact
    // moment (discord-bot/index.js) instead of up to a minute late.
    let nextPingAt = null;
    for (const boss of bosses) {
      const nextSpawnMs = new Date(boss.last_killed_at).getTime() + boss.interval_minutes * 60000 - EARLY_MARGIN_MS;
      const spawnIso = new Date(nextSpawnMs).toISOString();
      const alreadyNotified = boss.notified_spawn_at && new Date(boss.notified_spawn_at).getTime() === nextSpawnMs;
      if (alreadyNotified || nextSpawnMs <= now) continue;
      const pingMs = nextSpawnMs - (boss.notify_lead_minutes || 5) * 60 * 1000;
      if (pingMs > now) {
        if (nextPingAt === null || pingMs < nextPingAt) nextPingAt = pingMs;
        continue;
      }

      // Claimed before posting: two runs at once (the bot's exact-time call
      // and its every-minute check, or two PCs while the host changes) can
      // both get here, and only the one whose UPDATE lands posts the ping.
      const { rows: claimed } = await sql`
        UPDATE boss_timers SET notified_spawn_at = ${spawnIso}
        WHERE id = ${boss.id} AND notified_spawn_at IS DISTINCT FROM ${spawnIso}::timestamptz
        RETURNING id
      `;
      if (!claimed.length) continue;

      // The real spawn time as Discord timestamps: everyone sees it on their
      // own clock, and "in 5 minutes" counts down live.
      const unix = Math.floor(nextSpawnMs / 1000);
      // retriesLeft: 0 -- see the same note on the boss-kill confirmation
      // post above; a 429 retry here risks a duplicate "@everyone" ping.
      const discordRes = await discordFetch(
        `https://discord.com/api/v10/channels/${channelId}/messages`,
        {
          method: 'POST',
          headers: { Authorization: `Bot ${botToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: `@everyone ⏰ **${boss.name}** spawns <t:${unix}:R> (at <t:${unix}:t>)!` }),
        },
        0
      ).catch((err) => ({ ok: false, text: async () => err.message }));
      if (!discordRes.ok) {
        console.error('discord notify failed', boss.name, await discordRes.text());
        // Unclaimed, so the next run tries again.
        await sql`UPDATE boss_timers SET notified_spawn_at = ${boss.notified_spawn_at} WHERE id = ${boss.id} AND notified_spawn_at = ${spawnIso}::timestamptz`;
        continue;
      }
      notified.push(boss.name);
    }

    res.json({ checked: bosses.length, notified, nextPingAt: nextPingAt === null ? null : new Date(nextPingAt).toISOString() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'database unavailable' });
  }
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'username and password are required' });
  try {
    await ensureSchema();
    const { rows } = await sql`SELECT id, username, password_hash, role FROM users WHERE LOWER(username) = LOWER(${username})`;
    const user = rows[0];
    if (!user || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'incorrect username or password' });
    }
    setAuthCookie(res, user.id);
    await logActivity(req, { action: 'login', entityType: 'user', entityId: user.id, description: `Logged in as "${user.username}"`, user });
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'database unavailable' });
  }
});

app.post('/api/logout', (req, res) => {
  clearAuthCookie(res);
  res.status(204).end();
});

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'login.html'));
});

app.get('/login.html', (req, res) => res.redirect('/login'));
app.get('/index.html', (req, res) => res.redirect('/'));

// Viewing the site — every page and every GET /api/* — requires no login at
// all; anyone without a session is just a "viewer" by default. A couple of
// routes are GET but have a real mutating side effect (they register
// Discord commands / write icon URLs) — treated as writes here too, even
// though the blanket rule below only keys off HTTP method. User management
// is admin-only regardless of method.
const ADMIN_ONLY_GET_PATHS = new Set([
  '/api/discord/register-commands',
  '/api/item-categories/apply-icon-manifest',
  '/api/discord/cave-attendance-duplicates',
]);

// Registered after (not before, unlike poll-boss-kills) the gating
// middleware below, so it needs an explicit bypass here — it's protected by
// its own CRON_SECRET bearer check instead, since Vercel Cron/an external
// scheduler calls it directly with no user cookie at all.
const COOKIE_AUTH_EXEMPT_PATHS = new Set(['/api/discord/poll-cave-attendance']);

// Enforced here in one place rather than per-route, so a new mutating
// endpoint is safe-by-default instead of accidentally open to viewers.
// Stashes the resolved user on req.currentUser so route handlers can log
// activity without a second lookup.
app.use(async (req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  if (COOKIE_AUTH_EXEMPT_PATHS.has(req.path)) return next();
  const needsAuth = req.method !== 'GET' || ADMIN_ONLY_GET_PATHS.has(req.path);
  const needsAdmin =
    req.path.startsWith('/api/users') ||
    req.path === '/api/activity-log' ||
    req.path.startsWith('/api/discord/cave-attendance-duplicates') ||
    ADMIN_ONLY_GET_PATHS.has(req.path);
  if (!needsAuth && !needsAdmin) return next();

  const user = await getCurrentUser(req);
  req.currentUser = user;
  if (needsAdmin && !isAdminUser(user)) {
    return res.status(403).json({ error: 'admin access required' });
  }
  if (needsAuth && !canEdit(user)) {
    return res.status(403).json({ error: 'view-only access — log in to make changes' });
  }
  next();
});

app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/api/session', async (req, res) => {
  const user = await getCurrentUser(req);
  res.json({ role: user?.role || 'viewer', username: user?.username || null });
});

app.use('/api', withSchema);

const USER_ROLES = new Set(['admin', 'editor', 'viewer']);

app.get('/api/users', async (req, res) => {
  const { rows } = await sql`SELECT id, username, role, created_at FROM users ORDER BY created_at ASC`;
  res.json(rows.map((r) => ({ id: r.id, username: r.username, role: r.role, createdAt: r.created_at })));
});

app.post('/api/users', async (req, res) => {
  const { username, password, role } = req.body || {};
  if (!username || !username.trim()) return res.status(400).json({ error: 'username is required' });
  if (!password || password.length < 8) return res.status(400).json({ error: 'password must be at least 8 characters' });
  if (!USER_ROLES.has(role)) return res.status(400).json({ error: 'role must be admin, editor, or viewer' });

  const trimmedUsername = username.trim();
  const { rows: existing } = await sql`SELECT id FROM users WHERE LOWER(username) = LOWER(${trimmedUsername})`;
  if (existing[0]) return res.status(400).json({ error: 'that username is already taken' });

  const id = crypto.randomUUID();
  const { rows } = await sql`
    INSERT INTO users (id, username, password_hash, role)
    VALUES (${id}, ${trimmedUsername}, ${hashPassword(password)}, ${role})
    RETURNING id, username, role, created_at
  `;
  const row = rows[0];
  await logActivity(req, {
    action: 'create',
    entityType: 'user',
    entityId: row.id,
    description: `Created user "${row.username}" with role ${row.role}`,
    after: { username: row.username, role: row.role },
  });
  res.status(201).json({ id: row.id, username: row.username, role: row.role, createdAt: row.created_at });
});

app.put('/api/users/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM users WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'user not found' });

  const { username, password, role } = req.body || {};
  let nextUsername = existing.username;
  let nextPasswordHash = existing.password_hash;
  let nextRole = existing.role;

  if (username !== undefined) {
    if (!username.trim()) return res.status(400).json({ error: 'username cannot be empty' });
    const { rows: dupe } = await sql`SELECT id FROM users WHERE LOWER(username) = LOWER(${username.trim()}) AND id != ${existing.id}`;
    if (dupe[0]) return res.status(400).json({ error: 'that username is already taken' });
    nextUsername = username.trim();
  }
  if (password !== undefined && password !== '') {
    if (password.length < 8) return res.status(400).json({ error: 'password must be at least 8 characters' });
    nextPasswordHash = hashPassword(password);
  }
  if (role !== undefined) {
    if (!USER_ROLES.has(role)) return res.status(400).json({ error: 'role must be admin, editor, or viewer' });
    if (existing.role === 'admin' && role !== 'admin') {
      const { rows: adminCountRows } = await sql`SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin'`;
      if (adminCountRows[0].count <= 1) {
        return res.status(400).json({ error: 'cannot demote the last remaining admin' });
      }
    }
    nextRole = role;
  }

  const { rows } = await sql`
    UPDATE users SET username = ${nextUsername}, password_hash = ${nextPasswordHash}, role = ${nextRole}
    WHERE id = ${req.params.id}
    RETURNING id, username, role, created_at
  `;
  const row = rows[0];
  clearUserCache();
  await logActivity(req, {
    action: 'update',
    entityType: 'user',
    entityId: row.id,
    description: `Updated user "${row.username}" (role: ${row.role})`,
    before: { username: existing.username, role: existing.role },
    after: { username: row.username, role: row.role },
  });
  res.json({ id: row.id, username: row.username, role: row.role, createdAt: row.created_at });
});

app.delete('/api/users/:id', async (req, res) => {
  if (req.params.id === req.currentUser.id) {
    return res.status(400).json({ error: "you can't delete your own account" });
  }
  const { rows: existingRows } = await sql`SELECT username, role FROM users WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'user not found' });

  if (existing.role === 'admin') {
    const { rows: adminCountRows } = await sql`SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin'`;
    if (adminCountRows[0].count <= 1) {
      return res.status(400).json({ error: 'cannot delete the last remaining admin' });
    }
  }

  await sql`DELETE FROM users WHERE id = ${req.params.id}`;
  clearUserCache();
  await logActivity(req, { action: 'delete', entityType: 'user', entityId: req.params.id, description: `Deleted user "${existing.username}"`, before: { username: existing.username, role: existing.role } });
  res.status(204).end();
});

app.get('/api/activity-log', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 200, 1000);
  const entityType = req.query.entityType || null;
  const { rows } = entityType
    ? await sql`
        SELECT id, username, role, action, entity_type, entity_id, description, before_data, after_data, created_at
        FROM activity_log
        WHERE entity_type = ${entityType}
        ORDER BY created_at DESC
        LIMIT ${limit}
      `
    : await sql`
        SELECT id, username, role, action, entity_type, entity_id, description, before_data, after_data, created_at
        FROM activity_log
        ORDER BY created_at DESC
        LIMIT ${limit}
      `;
  res.json(
    rows.map((r) => ({
      id: r.id,
      username: r.username,
      role: r.role,
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      description: r.description,
      before: r.before_data,
      after: r.after_data,
      createdAt: r.created_at,
    }))
  );
});

// Scoped clear -- requires entityType so a stray call can't wipe the whole
// site's audit trail. Deliberately NOT logged itself: a "cleared the log"
// entry would immediately become the one thing left sitting in an
// otherwise-empty log, which defeats clearing it.
app.delete('/api/activity-log', async (req, res) => {
  const entityType = req.query.entityType;
  if (!entityType) return res.status(400).json({ error: 'entityType query param is required' });

  await sql`DELETE FROM activity_log WHERE entity_type = ${entityType}`;
  res.status(204).end();
});

app.get('/api/classes', async (req, res) => {
  res.json(await getClasses());
});

// Adding a class here is what "just add it and it shows up in Discord" means
// in practice: the /growth command's class choices are baked into the command
// definition at registration time (Discord has no live/dynamic choice list),
// so a new class only appears in Discord once registerCommands() re-runs —
// done automatically here rather than requiring a separate manual step.
app.post('/api/classes', async (req, res) => {
  const { name } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  const trimmed = name.trim();

  const { rows: existing } = await sql`SELECT id FROM classes WHERE LOWER(name) = LOWER(${trimmed})`;
  if (existing.length) return res.status(400).json({ error: 'that class already exists' });

  const id = crypto.randomUUID();
  await sql`INSERT INTO classes (id, name) VALUES (${id}, ${trimmed})`;

  let discordRegistered = false;
  let discordError = null;
  try {
    await registerCommands();
    discordRegistered = true;
  } catch (err) {
    discordError = err.message;
    console.error('failed to re-register Discord commands after adding class', err, err.details);
  }

  await logActivity(req, { action: 'create', entityType: 'class', entityId: id, description: `Added class "${trimmed}"`, after: { name: trimmed } });
  res.status(201).json({ id, name: trimmed, discordRegistered, discordError });
});

// Keyed by name (not id) since GET /api/classes returns plain name strings —
// existing consumers (member forms, class filters) expect that shape, so this
// avoids changing it just to thread ids through everywhere that uses it.
app.delete('/api/classes/:name', async (req, res) => {
  const { rowCount } = await sql`DELETE FROM classes WHERE name = ${req.params.name}`;
  if (!rowCount) return res.status(404).json({ error: 'class not found' });

  let discordRegistered = false;
  let discordError = null;
  try {
    await registerCommands();
    discordRegistered = true;
  } catch (err) {
    discordError = err.message;
    console.error('failed to re-register Discord commands after removing class', err, err.details);
  }

  await logActivity(req, { action: 'delete', entityType: 'class', entityId: req.params.name, description: `Removed class "${req.params.name}"`, before: { name: req.params.name } });
  res.json({ discordRegistered, discordError });
});

app.get('/api/discord/register-commands', async (req, res) => {
  try {
    const registered = await registerCommands();
    res.json({ registered: registered.map((c) => ({ name: c.name, description: c.description })) });
  } catch (err) {
    console.error(err, err.details);
    res.status(500).json({ error: err.message, details: err.details });
  }
});

app.get('/api/members', async (req, res) => {
  const { rows } = await sql`SELECT * FROM members ORDER BY created_at ASC`;
  const growthMap = await fetchGrowthByMemberIds(rows.map((r) => r.id));
  res.json(
    rows.map((row) => ({
      id: row.id,
      name: row.name,
      alias: row.alias,
      className: row.class_name,
      notes: row.notes,
      roster: row.roster || 'capital',
    guild: row.guild || '',
      createdAt: row.created_at,
      growth: growthMap.get(row.id) || [],
    }))
  );
});

// Members page: Capital only. Knight Members page (?roster=all): everyone.
const ROSTERS = ['capital', 'knight'];
// A new member's list from their name: "CAP | ..." / "CAPITAL | ..." is Capital.
const rosterForName = (name) => (/^\s*CAP(ITAL)?\s*\|/i.test(name || '') ? 'capital' : 'knight');
// A guild sets the list: CAPITAL is the Members page, any other guild the
// Knight Members page only.
const rosterForGuild = (guild) => (String(guild || '').trim().toUpperCase() === 'CAPITAL' ? 'capital' : 'knight');
// A new member's guild from their name: "CAP | ..." is CAPITAL, "Guild | Name" is Guild.
const guildForName = (name) => {
  if (rosterForName(name) === 'capital') return 'CAPITAL';
  const m = /^\s*([^|]+?)\s*\|/.exec(name || '');
  return m ? m[1] : '';
};

app.get('/api/members/export', async (req, res) => {
  const all = req.query.roster === 'all';
  const { rows } = all
    ? await sql`SELECT * FROM members ORDER BY roster ASC, guild ASC, name ASC`
    : await sql`SELECT * FROM members WHERE roster = 'capital' ORDER BY name ASC`;
  const growthMap = await fetchGrowthByMemberIds(rows.map((r) => r.id));

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Capital Records';
  workbook.created = new Date();

  const membersSheet = workbook.addWorksheet('Members');
  membersSheet.columns = [
    { header: 'Name', key: 'name', width: 24 },
    { header: 'Alias', key: 'alias', width: 20 },
    { header: 'Class', key: 'className', width: 20 },
    { header: 'Latest Growth Rate', key: 'latestRate', width: 20 },
    { header: 'Latest Growth Date', key: 'latestDate', width: 18 },
    { header: 'Notes', key: 'notes', width: 30 },
    { header: 'Guild', key: 'roster', width: 14 },
    { header: 'Joined', key: 'createdAt', width: 14 },
  ];
  membersSheet.getRow(1).font = { bold: true };

  rows.forEach((row) => {
    const growth = growthMap.get(row.id) || [];
    const latest = growth[growth.length - 1];
    membersSheet.addRow({
      name: row.name,
      alias: row.alias,
      className: row.class_name,
      latestRate: latest ? latest.rate : null,
      latestDate: latest ? latest.date : '',
      notes: row.notes,
      roster: row.guild || (row.roster === 'knight' ? '' : 'CAPITAL'),
      createdAt: new Date(row.created_at).toISOString().slice(0, 10),
    });
  });

  const growthSheet = workbook.addWorksheet('Growth History');
  growthSheet.columns = [
    { header: 'Name', key: 'name', width: 24 },
    { header: 'Date', key: 'date', width: 14 },
    { header: 'Rate', key: 'rate', width: 14 },
    { header: 'Note', key: 'note', width: 30 },
  ];
  growthSheet.getRow(1).font = { bold: true };

  rows.forEach((row) => {
    const growth = growthMap.get(row.id) || [];
    growth.forEach((g) => {
      growthSheet.addRow({ name: row.name, date: g.date, rate: g.rate, note: g.note });
    });
  });

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${all ? 'knight-members' : 'capital-records-members'}.xlsx"`);
  await workbook.xlsx.write(res);
  res.end();
});

app.post('/api/members', async (req, res) => {
  const { name, className, notes, alias, roster, guild } = req.body || {};
  if (!name || !name.trim() || !(await getClasses()).includes(className)) {
    return res.status(400).json({ error: 'name and a valid class are required' });
  }
  // A guild given decides the list; else the list given; else the name.
  const nextGuild = guild !== undefined ? String(guild).trim().slice(0, 60) : roster === 'capital' ? 'CAPITAL' : guildForName(name);
  const nextRoster = guild !== undefined ? rosterForGuild(nextGuild) : ROSTERS.includes(roster) ? roster : rosterForName(name);
  const id = crypto.randomUUID();
  const { rows } = await sql`
    INSERT INTO members (id, name, class_name, notes, alias, roster, guild)
    VALUES (${id}, ${name.trim()}, ${className}, ${(notes || '').trim()}, ${(alias || '').trim()}, ${nextRoster}, ${nextGuild})
    RETURNING *
  `;
  await logActivity(req, {
    action: 'create',
    entityType: 'member',
    entityId: rows[0].id,
    description: `Added member "${rows[0].name}"`,
    after: { name: rows[0].name, alias: rows[0].alias, className: rows[0].class_name, notes: rows[0].notes },
  });
  res.status(201).json(await serializeMember(rows[0]));
});

app.put('/api/members/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM members WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'member not found' });

  const { name, className, notes, alias, roster, guild } = req.body || {};
  let nextName = existing.name;
  let nextClassName = existing.class_name;
  let nextNotes = existing.notes;
  let nextAlias = existing.alias;
  let nextRoster = existing.roster || 'capital';
  let nextGuild = existing.guild || '';
  if (roster !== undefined && guild === undefined) {
    if (!ROSTERS.includes(roster)) return res.status(400).json({ error: 'roster must be capital or knight' });
    nextRoster = roster;
    if (roster === 'capital') nextGuild = 'CAPITAL';
  }
  // Changing the guild moves the member between the lists.
  if (guild !== undefined) {
    nextGuild = String(guild).trim().slice(0, 60);
    nextRoster = rosterForGuild(nextGuild);
  }

  if (name !== undefined) {
    if (!name.trim()) return res.status(400).json({ error: 'name cannot be empty' });
    nextName = name.trim();
  }
  if (className !== undefined) {
    if (!(await getClasses()).includes(className)) return res.status(400).json({ error: 'invalid class' });
    nextClassName = className;
  }
  if (notes !== undefined) nextNotes = notes.trim();
  if (alias !== undefined) nextAlias = alias.trim();

  // A new name goes everywhere the old one was kept as text (loot, buyers,
  // crusades...: lib/memberRename.js), not just on the Members list.
  if (nextName !== existing.name) await renameMember(existing, nextName);
  const { rows } = await sql`
    UPDATE members SET name = ${nextName}, class_name = ${nextClassName}, notes = ${nextNotes}, alias = ${nextAlias}, roster = ${nextRoster}, guild = ${nextGuild}
    WHERE id = ${req.params.id}
    RETURNING *
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'member',
    entityId: rows[0].id,
    description: `Updated member "${rows[0].name}"`,
    before: { name: existing.name, alias: existing.alias, className: existing.class_name, notes: existing.notes },
    after: { name: rows[0].name, alias: rows[0].alias, className: rows[0].class_name, notes: rows[0].notes },
  });
  res.json(await serializeMember(rows[0]));
});

app.delete('/api/members/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM members WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  const { rowCount } = await sql`DELETE FROM members WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'member not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'member',
    entityId: req.params.id,
    description: `Removed member "${existing?.name}"`,
    before: existing ? { name: existing.name, alias: existing.alias, className: existing.class_name, notes: existing.notes } : undefined,
  });
  res.status(204).end();
});

app.post('/api/members/:id/growth', async (req, res) => {
  const { rows: memberRows } = await sql`SELECT id, name FROM members WHERE id = ${req.params.id}`;
  if (!memberRows[0]) return res.status(404).json({ error: 'member not found' });

  const { date, rate, note } = req.body || {};
  const numericRate = Number(rate);
  if (!date || Number.isNaN(numericRate)) {
    return res.status(400).json({ error: 'date and a numeric rate are required' });
  }
  const id = crypto.randomUUID();
  const trimmedNote = (note || '').trim();
  await sql`
    INSERT INTO growth_entries (id, member_id, date, rate, note)
    VALUES (${id}, ${req.params.id}, ${date}, ${numericRate}, ${trimmedNote})
  `;
  await logActivity(req, {
    action: 'create',
    entityType: 'growth_entry',
    entityId: id,
    description: `Added growth entry for "${memberRows[0].name}" (${date}: ${numericRate})`,
    after: { member: memberRows[0].name, date, rate: numericRate, note: trimmedNote },
  });
  res.status(201).json({ id, date, rate: numericRate, note: trimmedNote });
});

app.delete('/api/members/:id/growth/:growthId', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT date, rate, note FROM growth_entries WHERE id = ${req.params.growthId} AND member_id = ${req.params.id}`;
  const existing = existingRows[0];
  const { rowCount } = await sql`
    DELETE FROM growth_entries WHERE id = ${req.params.growthId} AND member_id = ${req.params.id}
  `;
  if (!rowCount) return res.status(404).json({ error: 'growth entry not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'growth_entry',
    entityId: req.params.growthId,
    description: 'Removed a growth entry',
    before: existing ? { date: existing.date, rate: Number(existing.rate), note: existing.note } : undefined,
  });
  res.status(204).end();
});

app.get('/api/queue', async (req, res) => {
  const { rows } = await sql`SELECT slot, names, done FROM queue_slots`;
  const queue = SLOTS.reduce((acc, slot) => {
    acc[slot] = [];
    return acc;
  }, {});
  const done = SLOTS.reduce((acc, slot) => {
    acc[slot] = [];
    return acc;
  }, {});
  rows.forEach((row) => {
    queue[row.slot] = row.names;
    done[row.slot] = row.done;
  });
  res.json({ slots: SLOTS, queue, done });
});

// An earlier version of this feature stored `done` as plain name strings
// instead of {name, completedAt} objects — normalize either shape.
function doneEntryName(d) {
  return typeof d === 'string' ? d : d.name;
}

app.put('/api/queue/:slot', async (req, res) => {
  const slot = req.params.slot;
  if (!SLOTS.includes(slot)) return res.status(400).json({ error: 'invalid slot' });

  const { names } = req.body || {};
  if (!Array.isArray(names) || !names.every((n) => typeof n === 'string')) {
    return res.status(400).json({ error: 'names must be an array of strings' });
  }

  const cleaned = names.map((n) => n.trim()).filter(Boolean);
  const { rows: existingRows } = await sql`SELECT names, done FROM queue_slots WHERE slot = ${slot}`;
  const existingNames = existingRows[0]?.names || [];
  const existingDone = existingRows[0]?.done || [];
  const doneNames = new Set(existingDone.map(doneEntryName));

  // Anyone already marked complete for this slot can't be re-queued for it.
  const newlyAdded = cleaned.filter((n) => !existingNames.includes(n));
  const blocked = newlyAdded.find((n) => doneNames.has(n));
  if (blocked) {
    return res.status(400).json({ error: `${blocked} has already received this insignia part` });
  }

  await sql`
    INSERT INTO queue_slots (slot, names) VALUES (${slot}, ${JSON.stringify(cleaned)})
    ON CONFLICT (slot) DO UPDATE SET names = ${JSON.stringify(cleaned)}
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'queue_slot',
    entityId: slot,
    description: `Updated the ${slot} insignia queue`,
    before: { names: existingNames },
    after: { names: cleaned },
  });
  res.json({ slot, names: cleaned, done: existingDone });
});

// Marks a queued member as having received this insignia part: removes them
// from the active queue and adds a permanent (never-pruned) completion
// record, so they can't be re-queued for the same part later.
app.post('/api/queue/:slot/complete', async (req, res) => {
  const slot = req.params.slot;
  if (!SLOTS.includes(slot)) return res.status(400).json({ error: 'invalid slot' });

  const { name } = req.body || {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'name is required' });
  }
  const trimmedName = name.trim();

  const { rows } = await sql`SELECT names, done FROM queue_slots WHERE slot = ${slot}`;
  const existingNames = rows[0]?.names || [];
  const existingDone = rows[0]?.done || [];
  if (!existingNames.includes(trimmedName)) {
    return res.status(400).json({ error: 'name is not in this queue' });
  }

  const nextNames = existingNames.filter((n) => n !== trimmedName);
  const nextDone = [...existingDone, { name: trimmedName, completedAt: new Date().toISOString() }];
  await sql`
    UPDATE queue_slots SET names = ${JSON.stringify(nextNames)}, done = ${JSON.stringify(nextDone)}
    WHERE slot = ${slot}
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'queue_slot',
    entityId: slot,
    description: `Marked "${trimmedName}" as received ${slot} insignia`,
    before: { names: existingNames },
    after: { names: nextNames },
  });
  res.json({ slot, names: nextNames, done: nextDone });
});

// Undo a completion record (e.g. checked by mistake) — does not re-queue them.
app.delete('/api/queue/:slot/complete/:name', async (req, res) => {
  const slot = req.params.slot;
  if (!SLOTS.includes(slot)) return res.status(400).json({ error: 'invalid slot' });

  const { rows } = await sql`SELECT done FROM queue_slots WHERE slot = ${slot}`;
  const existingDone = rows[0]?.done || [];
  const nextDone = existingDone.filter((d) => doneEntryName(d) !== req.params.name);
  await sql`UPDATE queue_slots SET done = ${JSON.stringify(nextDone)} WHERE slot = ${slot}`;
  await logActivity(req, {
    action: 'update',
    entityType: 'queue_slot',
    entityId: slot,
    description: `Undid "${req.params.name}"'s completion record for ${slot}`,
    before: { done: existingDone.map(doneEntryName) },
    after: { done: nextDone.map(doneEntryName) },
  });
  res.json({ slot, done: nextDone });
});

function serializeBossTimer(row) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    spawnTime: row.spawn_time,
    intervalMinutes: row.interval_minutes,
    lastKilledAt: row.last_killed_at,
    notifyLeadMinutes: row.notify_lead_minutes,
    notes: row.notes,
    createdAt: row.created_at,
  };
}

function bossTimerSnapshot(row) {
  return {
    name: row.name,
    type: row.type,
    spawnTime: row.spawn_time,
    intervalMinutes: row.interval_minutes,
    notifyLeadMinutes: row.notify_lead_minutes,
    notes: row.notes,
  };
}

function validateNotifyLeadMinutes(value) {
  const mins = Number(value);
  return Number.isFinite(mins) && mins > 0 ? mins : null;
}

app.get('/api/boss-timers', async (req, res) => {
  const { rows } = await sql`SELECT * FROM boss_timers ORDER BY created_at ASC`;
  res.json(rows.map(serializeBossTimer));
});

app.post('/api/boss-timers', async (req, res) => {
  const { name, type, spawnTime, intervalMinutes, notifyLeadMinutes, notes } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  if (type !== 'daily' && type !== 'interval') {
    return res.status(400).json({ error: 'type must be "daily" or "interval"' });
  }
  if (type === 'daily' && (!spawnTime || !/^\d{2}:\d{2}$/.test(spawnTime))) {
    return res.status(400).json({ error: 'spawnTime must be in HH:MM format' });
  }
  if (type === 'interval') {
    const mins = Number(intervalMinutes);
    if (!Number.isFinite(mins) || mins < 1) {
      return res.status(400).json({ error: 'intervalMinutes must be a positive number' });
    }
  }
  const leadMinutes = notifyLeadMinutes !== undefined ? validateNotifyLeadMinutes(notifyLeadMinutes) : 5;
  if (leadMinutes === null) return res.status(400).json({ error: 'notifyLeadMinutes must be a positive number' });

  const id = crypto.randomUUID();
  const { rows } = await sql`
    INSERT INTO boss_timers (id, name, type, spawn_time, interval_minutes, notify_lead_minutes, notes)
    VALUES (
      ${id}, ${name.trim()}, ${type},
      ${type === 'daily' ? spawnTime : null},
      ${type === 'interval' ? Number(intervalMinutes) : null},
      ${leadMinutes},
      ${(notes || '').trim()}
    )
    RETURNING *
  `;
  await logActivity(req, { action: 'create', entityType: 'boss_timer', entityId: rows[0].id, description: `Added boss timer "${rows[0].name}"`, after: bossTimerSnapshot(rows[0]) });
  await normalizeCaveBossNames();
  res.status(201).json(serializeBossTimer(rows[0]));
});

app.put('/api/boss-timers/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM boss_timers WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'boss timer not found' });

  const { name, type, spawnTime, intervalMinutes, notifyLeadMinutes, notes } = req.body || {};

  let nextType = existing.type;
  if (type !== undefined) {
    if (type !== 'daily' && type !== 'interval') {
      return res.status(400).json({ error: 'type must be "daily" or "interval"' });
    }
    nextType = type;
  }

  let nextSpawnTime = existing.spawn_time;
  let nextIntervalMinutes = existing.interval_minutes;
  if (nextType === 'daily') {
    if (spawnTime !== undefined) {
      if (!/^\d{2}:\d{2}$/.test(spawnTime)) return res.status(400).json({ error: 'spawnTime must be in HH:MM format' });
      nextSpawnTime = spawnTime;
    }
    nextIntervalMinutes = null;
  } else {
    if (intervalMinutes !== undefined) {
      const mins = Number(intervalMinutes);
      if (!Number.isFinite(mins) || mins < 1) return res.status(400).json({ error: 'intervalMinutes must be a positive number' });
      nextIntervalMinutes = mins;
    }
    nextSpawnTime = null;
  }

  const nextName = name !== undefined ? name.trim() : existing.name;
  if (!nextName) return res.status(400).json({ error: 'name cannot be empty' });
  const nextNotes = notes !== undefined ? notes.trim() : existing.notes;

  let nextLeadMinutes = existing.notify_lead_minutes;
  if (notifyLeadMinutes !== undefined) {
    nextLeadMinutes = validateNotifyLeadMinutes(notifyLeadMinutes);
    if (nextLeadMinutes === null) return res.status(400).json({ error: 'notifyLeadMinutes must be a positive number' });
  }

  const { rows } = await sql`
    UPDATE boss_timers
    SET name = ${nextName}, type = ${nextType}, spawn_time = ${nextSpawnTime},
        interval_minutes = ${nextIntervalMinutes}, notify_lead_minutes = ${nextLeadMinutes}, notes = ${nextNotes}
    WHERE id = ${req.params.id}
    RETURNING *
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'boss_timer',
    entityId: rows[0].id,
    description: `Updated boss timer "${rows[0].name}"`,
    before: bossTimerSnapshot(existing),
    after: bossTimerSnapshot(rows[0]),
  });
  await normalizeCaveBossNames();
  res.json(serializeBossTimer(rows[0]));
});

app.post('/api/boss-timers/:id/kill', async (req, res) => {
  const { killedAt } = req.body || {};
  let killedAtValue = new Date();
  if (killedAt !== undefined) {
    killedAtValue = new Date(killedAt);
    if (Number.isNaN(killedAtValue.getTime())) return res.status(400).json({ error: 'killedAt must be a valid date' });
  }
  const { rows: existingRows } = await sql`SELECT last_killed_at FROM boss_timers WHERE id = ${req.params.id}`;
  const { rows } = await sql`
    UPDATE boss_timers SET last_killed_at = ${killedAtValue.toISOString()} WHERE id = ${req.params.id} AND type = 'interval'
    RETURNING *
  `;
  if (!rows[0]) return res.status(404).json({ error: 'interval boss timer not found' });
  await sql`
    INSERT INTO boss_kill_history (id, boss_id, boss_name, killed_at, source)
    VALUES (${crypto.randomUUID()}, ${rows[0].id}, ${rows[0].name}, ${killedAtValue.toISOString()}, 'manual')
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'boss_timer',
    entityId: rows[0].id,
    description: `Set "${rows[0].name}" kill time to ${killedAtValue.toISOString()}`,
    before: { lastKilledAt: existingRows[0]?.last_killed_at ?? null },
    after: { lastKilledAt: rows[0].last_killed_at },
  });
  res.json(serializeBossTimer(rows[0]));
});

app.delete('/api/boss-timers/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM boss_timers WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  const { rowCount } = await sql`DELETE FROM boss_timers WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'boss timer not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'boss_timer',
    entityId: req.params.id,
    description: `Removed boss timer "${existing?.name}"`,
    before: existing ? bossTimerSnapshot(existing) : undefined,
  });
  res.status(204).end();
});

app.get('/api/boss-history', async (req, res) => {
  const { rows } = await sql`
    SELECT id, boss_name, killed_at, source, discord_author
    FROM boss_kill_history
    ORDER BY killed_at DESC
    LIMIT 200
  `;
  res.json(
    rows.map((r) => ({
      id: r.id,
      bossName: r.boss_name,
      killedAt: r.killed_at,
      source: r.source,
      discordAuthor: r.discord_author,
    }))
  );
});

app.delete('/api/boss-history/:id', async (req, res) => {
  const { rows: entryRows } = await sql`SELECT * FROM boss_kill_history WHERE id = ${req.params.id}`;
  const entry = entryRows[0];
  if (!entry) return res.status(404).json({ error: 'history entry not found' });

  // If this entry's killed_at is what boss_timers.last_killed_at is currently
  // set to, deleting it without also rolling the timer back would leave the
  // countdown pointed at a kill that no longer appears in the log at all.
  // Compared by exact value against the live column — NOT by "is this the
  // max killed_at in the log" — because poll-boss-kills sets last_killed_at
  // from whichever message it processes last in Discord's posting order,
  // which isn't necessarily the entry with the latest computed kill time
  // (e.g. a wrongly-logged entry can sit at a non-max timestamp while still
  // being the one actually driving the timer).
  let revertedBossId = null;
  let revertedTo = null;
  if (entry.boss_id) {
    const { rows: bossRows } = await sql`SELECT last_killed_at FROM boss_timers WHERE id = ${entry.boss_id}`;
    const boss = bossRows[0];
    const isCurrent = boss?.last_killed_at && new Date(boss.last_killed_at).getTime() === new Date(entry.killed_at).getTime();
    if (isCurrent) {
      const { rows: nextRows } = await sql`
        SELECT killed_at FROM boss_kill_history
        WHERE boss_id = ${entry.boss_id} AND id != ${entry.id}
        ORDER BY killed_at DESC LIMIT 1
      `;
      revertedBossId = entry.boss_id;
      revertedTo = nextRows[0]?.killed_at || null;
      await sql`UPDATE boss_timers SET last_killed_at = ${revertedTo} WHERE id = ${entry.boss_id}`;
    }
  }

  await sql`DELETE FROM boss_kill_history WHERE id = ${req.params.id}`;
  await logActivity(req, {
    action: 'delete',
    entityType: 'boss_kill_history',
    entityId: req.params.id,
    description: `Removed a "${entry.boss_name}" kill history entry`,
    before: { bossName: entry.boss_name, killedAt: entry.killed_at, source: entry.source, discordAuthor: entry.discord_author },
  });
  res.json({ deleted: true, revertedBossId, revertedTo });
});

// Read-only peek at the configured boss channel's recent history, for
// diagnosing why auto-detection did/didn't match. Cookie-gated like the
// rest of the app rather than CRON_SECRET-gated like the poller itself.
app.get('/api/discord/boss-channel-messages', async (req, res) => {
  const channelId = process.env.DISCORD_BOSS_CHANNEL_ID;
  const botToken = process.env.DISCORD_BOT_TOKEN;
  if (!channelId || !botToken) {
    return res.json({ skipped: true, reason: 'DISCORD_BOSS_CHANNEL_ID or DISCORD_BOT_TOKEN not configured' });
  }
  const url = new URL(`https://discord.com/api/v10/channels/${channelId}/messages`);
  url.searchParams.set('limit', '100');
  const discordRes = await discordFetch(url, { headers: { Authorization: `Bot ${botToken}` } });
  if (!discordRes.ok) {
    const details = await discordRes.text();
    return res.status(502).json({ error: 'discord fetch failed', details });
  }
  const messages = (await discordRes.json()).slice().reverse();
  if (req.query.raw) return res.json(messages);
  res.json(
    messages.map((m) => ({
      timestamp: m.timestamp,
      author: m.author?.global_name || m.author?.username,
      content: m.content,
      attachments: (m.attachments || []).map((a) => a.filename),
      embeds: (m.embeds || []).length,
      type: m.type,
      hasSnapshots: !!(m.message_snapshots && m.message_snapshots.length),
    }))
  );
});

app.get('/api/item-categories', async (req, res) => {
  const { rows } = await sql`SELECT id, name, icon_url, hidden FROM item_categories ORDER BY created_at ASC`;
  res.json(rows.map((r) => ({ id: r.id, name: r.name, iconUrl: r.icon_url, hidden: r.hidden })));
});

app.get('/api/item-categories/apply-icon-manifest', async (req, res) => {
  const results = [];
  for (const entry of ICON_MANIFEST) {
    const iconUrl = entry.file ? `/item-icons/${entry.file}` : null;
    const { rows: existing } = await sql`SELECT id FROM item_categories WHERE LOWER(name) = LOWER(${entry.name})`;
    if (existing.length) {
      // Only touch icon_url when the manifest actually has one to apply — a
      // name-only entry (no icon source yet) shouldn't blank out an icon
      // someone already set by hand via Manage Items.
      if (iconUrl) {
        await sql`UPDATE item_categories SET icon_url = ${iconUrl} WHERE id = ${existing[0].id}`;
        results.push({ name: entry.name, action: 'updated' });
      } else {
        results.push({ name: entry.name, action: 'skipped (already exists)' });
      }
    } else {
      await sql`INSERT INTO item_categories (id, name, icon_url) VALUES (${crypto.randomUUID()}, ${entry.name}, ${iconUrl})`;
      results.push({ name: entry.name, action: 'created' });
    }
  }
  res.json({ results });
});

app.post('/api/item-categories', async (req, res) => {
  const { name, iconUrl } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });

  const trimmed = name.trim();
  const { rows: existing } = await sql`
    SELECT id FROM item_categories WHERE LOWER(name) = LOWER(${trimmed})
  `;
  if (existing.length) return res.status(400).json({ error: 'that item already exists' });

  const id = crypto.randomUUID();
  const trimmedIcon = (iconUrl || '').trim() || null;
  await sql`INSERT INTO item_categories (id, name, icon_url) VALUES (${id}, ${trimmed}, ${trimmedIcon})`;
  await logActivity(req, { action: 'create', entityType: 'item_category', entityId: id, description: `Added item "${trimmed}"`, after: { name: trimmed, iconUrl: trimmedIcon } });
  res.status(201).json({ id, name: trimmed, iconUrl: trimmedIcon });
});

app.put('/api/item-categories/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM item_categories WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'item not found' });

  const { name, iconUrl, hidden } = req.body || {};
  let nextName = existing.name;
  if (name !== undefined) {
    if (!name.trim()) return res.status(400).json({ error: 'name cannot be empty' });
    nextName = name.trim();

    const { rows: dupRows } = await sql`
      SELECT id FROM item_categories WHERE LOWER(name) = LOWER(${nextName}) AND id != ${req.params.id}
    `;
    if (dupRows.length) return res.status(400).json({ error: 'that item already exists' });
  }
  const nextIcon = iconUrl !== undefined ? (iconUrl || '').trim() || null : existing.icon_url;
  const nextHidden = hidden !== undefined ? !!hidden : existing.hidden;

  await sql`UPDATE item_categories SET name = ${nextName}, icon_url = ${nextIcon}, hidden = ${nextHidden} WHERE id = ${req.params.id}`;
  await logActivity(req, {
    action: 'update',
    entityType: 'item_category',
    entityId: req.params.id,
    description: `Updated item "${nextName}"`,
    before: { name: existing.name, iconUrl: existing.icon_url, hidden: existing.hidden },
    after: { name: nextName, iconUrl: nextIcon, hidden: nextHidden },
  });
  res.json({ id: req.params.id, name: nextName, iconUrl: nextIcon, hidden: nextHidden });
});

app.delete('/api/item-categories/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT name, icon_url FROM item_categories WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  const { rowCount } = await sql`DELETE FROM item_categories WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'item not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'item_category',
    entityId: req.params.id,
    description: `Removed item "${existing?.name}"`,
    before: existing ? { name: existing.name, iconUrl: existing.icon_url } : undefined,
  });
  res.status(204).end();
});

app.get('/api/loot', async (req, res) => {
  const { rows } = await sql`SELECT * FROM loot_sessions ORDER BY created_at ASC`;
  const recordsMap = await fetchLootRecords(rows.map((r) => r.id));
  res.json(rows.map((row) => serializeLootSession(row, recordsMap.get(row.id))));
});

app.get('/api/loot/:id', async (req, res) => {
  const { rows } = await sql`SELECT * FROM loot_sessions WHERE id = ${req.params.id}`;
  if (!rows[0]) return res.status(404).json({ error: 'session not found' });
  const recordsMap = await fetchLootRecords([rows[0].id]);
  res.json(serializeLootSession(rows[0], recordsMap.get(rows[0].id)));
});

app.post('/api/loot', async (req, res) => {
  const { date, run, notes } = req.body || {};
  if (!date) return res.status(400).json({ error: 'date is required' });

  const id = crypto.randomUUID();
  const { rows } = await sql`
    INSERT INTO loot_sessions (id, date, run, notes)
    VALUES (${id}, ${date}, ${(run || '').trim()}, ${(notes || '').trim()})
    RETURNING *
  `;
  await logActivity(req, {
    action: 'create',
    entityType: 'loot_session',
    entityId: rows[0].id,
    description: `Logged a Guild Dungeon date: ${rows[0].date}${rows[0].run ? ` (${rows[0].run})` : ''}`,
    after: { date: rows[0].date, run: rows[0].run, notes: rows[0].notes },
  });
  res.status(201).json(serializeLootSession(rows[0], []));
});

app.put('/api/loot/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM loot_sessions WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'session not found' });

  const { date, run, notes, absentees } = req.body || {};
  if (date !== undefined && !date) return res.status(400).json({ error: 'date cannot be empty' });
  if (absentees !== undefined && (!Array.isArray(absentees) || !absentees.every((a) => typeof a === 'string'))) {
    return res.status(400).json({ error: 'absentees must be an array of member ids' });
  }

  const nextDate = date !== undefined ? date : existing.date;
  const nextRun = run !== undefined ? run.trim() : existing.run;
  const nextNotes = notes !== undefined ? notes.trim() : existing.notes;
  const nextAbsentees = absentees !== undefined ? absentees : existing.absentees;

  const { rows } = await sql`
    UPDATE loot_sessions
    SET date = ${nextDate}, run = ${nextRun}, notes = ${nextNotes}, absentees = ${JSON.stringify(nextAbsentees)}
    WHERE id = ${req.params.id}
    RETURNING *
  `;
  const recordsMap = await fetchLootRecords([rows[0].id]);
  const [beforeAbsentees, afterAbsentees] = await Promise.all([
    memberNamesForIds(existing.absentees || []),
    memberNamesForIds(rows[0].absentees || []),
  ]);
  await logActivity(req, {
    action: 'update',
    entityType: 'loot_session',
    entityId: rows[0].id,
    description: `Updated Guild Dungeon date: ${rows[0].date}${rows[0].run ? ` (${rows[0].run})` : ''}`,
    before: { date: existing.date, run: existing.run, notes: existing.notes, absentees: beforeAbsentees },
    after: { date: rows[0].date, run: rows[0].run, notes: rows[0].notes, absentees: afterAbsentees },
  });
  res.json(serializeLootSession(rows[0], recordsMap.get(rows[0].id)));
});

app.delete('/api/loot/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT date, run, notes FROM loot_sessions WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  const { rowCount } = await sql`DELETE FROM loot_sessions WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'session not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'loot_session',
    entityId: req.params.id,
    description: 'Deleted a Guild Dungeon date',
    before: existing ? { date: existing.date, run: existing.run, notes: existing.notes } : undefined,
  });
  res.status(204).end();
});

// Finalizes attendance for a session. If the session's "run" name matches an
// interval-type boss timer, posts a Discord button to the boss channel —
// clicking it (handled in lib/discord.js) is what actually restarts that
// boss's timer, so a raid officer confirms the kill from Discord rather than
// this endpoint restarting it unconditionally from a possibly-wrong name match.
app.post('/api/loot/:id/submit-attendance', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM loot_sessions WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'session not found' });

  if (existing.attendance_submitted_at) {
    const recordsMap = await fetchLootRecords([existing.id]);
    return res.json({
      session: serializeLootSession(existing, recordsMap.get(existing.id)),
      alreadySubmitted: true,
    });
  }

  const { rows: bosses } = await sql`SELECT id, name FROM boss_timers WHERE type = 'interval'`;
  const matchedBoss = matchBossByRunName(existing.run, bosses);

  const { rows } = await sql`
    UPDATE loot_sessions SET attendance_submitted_at = now(), boss_id = ${matchedBoss ? matchedBoss.id : null}
    WHERE id = ${req.params.id}
    RETURNING *
  `;
  const updated = rows[0];

  let discordPosted = false;
  let discordSkippedReason = null;
  if (matchedBoss) {
    const channelId = process.env.DISCORD_BOSS_CHANNEL_ID;
    const botToken = process.env.DISCORD_BOT_TOKEN;
    if (!channelId || !botToken) {
      discordSkippedReason = 'DISCORD_BOSS_CHANNEL_ID or DISCORD_BOT_TOKEN not configured';
    } else {
      try {
        // retriesLeft: 0 -- same reasoning as the other message-posting
        // calls above: a 429 retry resends the identical request, which can
        // double-post this if Discord's response was ambiguous.
        const discordRes = await discordFetch(
          `https://discord.com/api/v10/channels/${channelId}/messages`,
          {
            method: 'POST',
            headers: { Authorization: `Bot ${botToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              content: `📋 Attendance submitted for **${matchedBoss.name}** (${existing.run || existing.date}). Confirm the kill to start its timer:`,
              components: [
                {
                  type: 1,
                  components: [
                    {
                      type: 2,
                      style: 3,
                      label: `Confirm ${matchedBoss.name} kill`,
                      custom_id: `confirm_boss_kill:${matchedBoss.id}:${updated.id}`,
                    },
                  ],
                },
              ],
            }),
          },
          0
        );
        if (discordRes.ok) {
          discordPosted = true;
        } else {
          discordSkippedReason = await discordRes.text();
          console.error('discord confirm-kill post failed', discordSkippedReason);
        }
      } catch (err) {
        discordSkippedReason = err.message;
        console.error('discord confirm-kill post failed', err);
      }
    }
  }

  const recordsMap = await fetchLootRecords([updated.id]);
  await logActivity(req, {
    action: 'update',
    entityType: 'loot_session',
    entityId: updated.id,
    description: `Submitted attendance for ${updated.date}${updated.run ? ` (${updated.run})` : ''}`,
    before: { attendanceSubmittedAt: existing.attendance_submitted_at },
    after: { attendanceSubmittedAt: updated.attendance_submitted_at, matchedBoss: matchedBoss?.name || null },
  });
  res.json({
    session: serializeLootSession(updated, recordsMap.get(updated.id)),
    matchedBoss: matchedBoss ? { id: matchedBoss.id, name: matchedBoss.name } : null,
    discordPosted,
    discordSkippedReason,
  });
});

app.post('/api/loot/:id/raffle-log', async (req, res) => {
  const { rows: sessionRows } = await sql`SELECT raffle_log FROM loot_sessions WHERE id = ${req.params.id}`;
  const session = sessionRows[0];
  if (!session) return res.status(404).json({ error: 'session not found' });

  const { message } = req.body || {};
  if (!message || !message.trim()) return res.status(400).json({ error: 'message is required' });

  const entry = { id: crypto.randomUUID(), message: message.trim(), createdAt: new Date().toISOString() };
  const nextLog = [...(session.raffle_log || []), entry];

  await sql`UPDATE loot_sessions SET raffle_log = ${JSON.stringify(nextLog)} WHERE id = ${req.params.id}`;
  await logActivity(req, { action: 'create', entityType: 'raffle_log', entityId: req.params.id, description: entry.message, after: { message: entry.message } });
  res.status(201).json(entry);
});

// One raffle draw: gives `quantity` of an unassigned loot row to `winnerId`
// (the whole row, or a new row split off it) and adds the raffle-log line.
// The page used to do this in three requests -- ~11 database round trips one
// after another, 2-3s from the guild's side of the world -- and a second
// click meanwhile could draw again from a stale list (the same member
// winning twice). Here it's ONE statement, all or nothing, which also
// refuses a winner who already won this session and a row that's no longer
// unassigned or has too few left. Activity-log lines are written after the
// answer, so they don't add to the wait.
function lootRecordJson(row) {
  return {
    id: row.id,
    recipientId: row.recipient_id,
    recipientName: row.recipient_name,
    item: row.item,
    quantity: Number(row.quantity),
    notes: row.notes,
    viaRaffle: row.via_raffle,
    excludedFromRaffle: row.excluded_from_raffle,
    sent: row.sent,
    viaReservation: row.via_reservation,
    createdAt: row.created_at,
  };
}
app.post('/api/loot/:id/raffle-draw', async (req, res) => {
  const sessionId = req.params.id;
  const { recordId, winnerId } = req.body || {};
  const qty = Number((req.body || {}).quantity);
  if (!recordId || !winnerId) return res.status(400).json({ error: 'recordId and winnerId are required' });
  if (!Number.isInteger(qty) || qty < 1) return res.status(400).json({ error: 'quantity must be a positive whole number' });

  const newId = crypto.randomUUID();
  const entryId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  // Shared conditions: the row is still unassigned and in the raffle, and the
  // winner is a Capital member who hasn't won anything else this session.
  const { rows } = await sql`
    WITH winner AS (
      SELECT m.id, m.name FROM members m
      WHERE m.id = ${winnerId} AND m.roster = 'capital'
        AND NOT EXISTS (SELECT 1 FROM loot_records w WHERE w.session_id = ${sessionId} AND w.recipient_id = m.id AND w.via_raffle)
    ),
    whole AS (
      UPDATE loot_records r SET recipient_id = winner.id, recipient_name = winner.name, via_raffle = true
      FROM winner
      WHERE r.id = ${recordId} AND r.session_id = ${sessionId} AND r.recipient_id IS NULL
        AND NOT r.excluded_from_raffle AND r.quantity = ${qty}
      RETURNING r.*
    ),
    rest AS (
      UPDATE loot_records r SET quantity = r.quantity - ${qty}
      WHERE r.id = ${recordId} AND r.session_id = ${sessionId} AND r.recipient_id IS NULL
        AND NOT r.excluded_from_raffle AND r.quantity > ${qty} AND EXISTS (SELECT 1 FROM winner)
      RETURNING r.*
    ),
    split AS (
      INSERT INTO loot_records (id, session_id, recipient_id, recipient_name, item, quantity, notes, via_raffle, via_reservation)
      SELECT ${newId}, rest.session_id, winner.id, winner.name, rest.item, ${qty}, '', true, false FROM rest, winner
      RETURNING *
    ),
    won AS (SELECT * FROM whole UNION ALL SELECT * FROM split),
    logged AS (
      UPDATE loot_sessions s
      SET raffle_log = s.raffle_log || jsonb_build_array(jsonb_build_object(
        'id', ${entryId}::text,
        'message', '🏆 ' || (SELECT recipient_name FROM won) || ' won ' || (SELECT item FROM won) || ' (x' || ${qty}::int || ')',
        'createdAt', ${createdAt}::text))
      WHERE s.id = ${sessionId} AND EXISTS (SELECT 1 FROM won)
      RETURNING s.id
    )
    SELECT 'won' AS part, won.* FROM won
    UNION ALL
    SELECT 'rest' AS part, rest.* FROM rest
  `;
  const won = rows.find((r) => r.part === 'won');
  if (!won) {
    // Nothing was drawn: say why (rare -- a stale page or a double click).
    const [{ rows: rec }, { rows: prev }] = await Promise.all([
      sql`SELECT recipient_id, excluded_from_raffle, quantity FROM loot_records WHERE id = ${recordId} AND session_id = ${sessionId}`,
      sql`SELECT 1 FROM loot_records WHERE session_id = ${sessionId} AND recipient_id = ${winnerId} AND via_raffle LIMIT 1`,
    ]);
    const r = rec[0];
    const error = !r ? 'That loot row is gone -- the page will refresh.'
      : r.recipient_id ? 'That item was already given out -- the page will refresh.'
      : r.excluded_from_raffle ? 'That item is excluded from the raffle.'
      : Number(r.quantity) < qty ? `Only ${Number(r.quantity)} left of that item.`
      : prev.length ? 'That member already won this session -- draw again.'
      : 'That member is not in Capital (or no longer exists) -- reload the page and draw again.';
    return res.status(409).json({ error, stale: !r || !!r.recipient_id || Number(r.quantity) < qty });
  }
  const rest = rows.find((r) => r.part === 'rest') || null;
  const message = `🏆 ${won.recipient_name} won ${won.item} (x${qty})`;
  res.status(201).json({
    record: lootRecordJson(won),
    remaining: rest ? lootRecordJson(rest) : null,
    logEntry: { id: entryId, message, createdAt },
  });

  // The same activity-log lines as before, after answering.
  const logs = [logActivity(req, { action: 'create', entityType: 'raffle_log', entityId: sessionId, description: message, after: { message } })];
  if (rest) {
    logs.push(logActivity(req, {
      action: 'create', entityType: 'loot_record', entityId: won.id,
      description: `Added loot "${won.item}" (x${qty}) for ${won.recipient_name}`, after: lootRecordSnapshot(won),
    }));
    logs.push(logActivity(req, {
      action: 'update', entityType: 'loot_record', entityId: rest.id,
      description: `Updated loot "${rest.item}" (x${Number(rest.quantity)})`,
      before: lootRecordSnapshot({ ...rest, quantity: Number(rest.quantity) + qty }), after: lootRecordSnapshot(rest),
    }));
  } else {
    logs.push(logActivity(req, {
      action: 'update', entityType: 'loot_record', entityId: won.id,
      description: `Updated loot "${won.item}" (x${qty}) for ${won.recipient_name}`,
      before: lootRecordSnapshot({ ...won, recipient_name: '', via_raffle: false }), after: lootRecordSnapshot(won),
    }));
  }
  await Promise.all(logs);
});

app.delete('/api/loot/:id/raffle-log', async (req, res) => {
  const { rows: sessionRows } = await sql`SELECT id, raffle_log FROM loot_sessions WHERE id = ${req.params.id}`;
  if (!sessionRows[0]) return res.status(404).json({ error: 'session not found' });

  await sql`UPDATE loot_sessions SET raffle_log = '[]' WHERE id = ${req.params.id}`;
  await logActivity(req, {
    action: 'delete',
    entityType: 'raffle_log',
    entityId: req.params.id,
    description: 'Cleared the raffle activity log',
    before: { messages: (sessionRows[0].raffle_log || []).map((e) => e.message) },
  });
  res.status(204).end();
});

app.post('/api/loot/:id/records', async (req, res) => {
  const { rows: sessionRows } = await sql`SELECT id FROM loot_sessions WHERE id = ${req.params.id}`;
  if (!sessionRows[0]) return res.status(404).json({ error: 'session not found' });

  const { recipientId, item, quantity, notes, viaRaffle, viaReservation } = req.body || {};
  if (!item || !item.trim()) return res.status(400).json({ error: 'item is required' });
  const qty = quantity === undefined || quantity === '' ? 1 : Number(quantity);
  if (Number.isNaN(qty) || qty < 1) {
    return res.status(400).json({ error: 'quantity must be a positive number' });
  }

  let member = null;
  if (recipientId) {
    const { rows: memberRows } = await sql`SELECT id, name, roster FROM members WHERE id = ${recipientId}`;
    member = memberRows[0];
    if (!member) return res.status(400).json({ error: 'recipient does not exist' });
    if (member.roster !== 'capital') return res.status(400).json({ error: 'Guild Dungeon loot is for Capital members only' });
  }

  const id = crypto.randomUUID();
  const trimmedNotes = (notes || '').trim();
  const trimmedItem = item.trim();
  const { rows } = await sql`
    INSERT INTO loot_records (id, session_id, recipient_id, recipient_name, item, quantity, notes, via_raffle, via_reservation)
    VALUES (${id}, ${req.params.id}, ${member ? member.id : null}, ${member ? member.name : ''}, ${trimmedItem}, ${qty}, ${trimmedNotes}, ${!!viaRaffle}, ${!!viaReservation})
    RETURNING *
  `;
  const row = rows[0];
  await logActivity(req, {
    action: 'create',
    entityType: 'loot_record',
    entityId: row.id,
    description: `Added loot "${row.item}" (x${row.quantity})${row.recipient_name ? ` for ${row.recipient_name}` : ''}`,
    after: lootRecordSnapshot(row),
  });
  res.status(201).json({
    id: row.id,
    recipientId: row.recipient_id,
    recipientName: row.recipient_name,
    item: row.item,
    quantity: Number(row.quantity),
    notes: row.notes,
    viaRaffle: row.via_raffle,
    excludedFromRaffle: row.excluded_from_raffle,
    sent: row.sent,
    viaReservation: row.via_reservation,
    createdAt: row.created_at,
  });
});

app.put('/api/loot/:id/records/:recordId', async (req, res) => {
  const { rows: sessionRows } = await sql`SELECT id FROM loot_sessions WHERE id = ${req.params.id}`;
  if (!sessionRows[0]) return res.status(404).json({ error: 'session not found' });

  const { rows: recordRows } = await sql`
    SELECT * FROM loot_records WHERE id = ${req.params.recordId} AND session_id = ${req.params.id}
  `;
  const existing = recordRows[0];
  if (!existing) return res.status(404).json({ error: 'record not found' });

  const { recipientId, item, quantity, notes, viaRaffle, excludedFromRaffle, sent, viaReservation } = req.body || {};

  let nextRecipientId = existing.recipient_id;
  let nextRecipientName = existing.recipient_name;
  let nextViaRaffle = existing.via_raffle;
  let nextExcludedFromRaffle = existing.excluded_from_raffle;
  let nextSent = existing.sent;
  let nextViaReservation = existing.via_reservation;
  if (excludedFromRaffle !== undefined) nextExcludedFromRaffle = !!excludedFromRaffle;
  if (sent !== undefined) nextSent = !!sent;
  if (viaReservation !== undefined) nextViaReservation = !!viaReservation;
  if (recipientId !== undefined) {
    if (!recipientId) {
      nextRecipientId = null;
      nextRecipientName = '';
      nextViaRaffle = false; // no longer anyone's raffle win once unassigned
      nextSent = false; // nothing to mark "sent" once unassigned
      nextViaReservation = false; // no longer reserved once unassigned
    } else {
      const { rows: memberRows } = await sql`SELECT id, name, roster FROM members WHERE id = ${recipientId}`;
      const member = memberRows[0];
      if (!member) return res.status(400).json({ error: 'recipient does not exist' });
      if (member.roster !== 'capital') return res.status(400).json({ error: 'Guild Dungeon loot is for Capital members only' });
      nextRecipientId = member.id;
      nextRecipientName = member.name;
    }
  }
  if (viaRaffle !== undefined) nextViaRaffle = !!viaRaffle;

  let nextItem = existing.item;
  if (item !== undefined) {
    if (!item.trim()) return res.status(400).json({ error: 'item cannot be empty' });
    nextItem = item.trim();
  }

  let nextQuantity = existing.quantity;
  if (quantity !== undefined) {
    const qty = Number(quantity);
    if (Number.isNaN(qty) || qty < 1) return res.status(400).json({ error: 'quantity must be a positive number' });
    nextQuantity = qty;
  }

  const nextNotes = notes !== undefined ? notes.trim() : existing.notes;

  const { rows } = await sql`
    UPDATE loot_records
    SET recipient_id = ${nextRecipientId}, recipient_name = ${nextRecipientName},
        item = ${nextItem}, quantity = ${nextQuantity}, notes = ${nextNotes}, via_raffle = ${nextViaRaffle},
        excluded_from_raffle = ${nextExcludedFromRaffle}, sent = ${nextSent}, via_reservation = ${nextViaReservation}
    WHERE id = ${req.params.recordId}
    RETURNING *
  `;
  const row = rows[0];
  await logActivity(req, {
    action: 'update',
    entityType: 'loot_record',
    entityId: row.id,
    description: `Updated loot "${row.item}" (x${row.quantity})${row.recipient_name ? ` for ${row.recipient_name}` : ''}`,
    before: lootRecordSnapshot(existing),
    after: lootRecordSnapshot(row),
  });
  res.json({
    id: row.id,
    recipientId: row.recipient_id,
    recipientName: row.recipient_name,
    item: row.item,
    quantity: Number(row.quantity),
    notes: row.notes,
    viaRaffle: row.via_raffle,
    excludedFromRaffle: row.excluded_from_raffle,
    sent: row.sent,
    viaReservation: row.via_reservation,
    createdAt: row.created_at,
  });
});

app.delete('/api/loot/:id/records/:recordId', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM loot_records WHERE id = ${req.params.recordId} AND session_id = ${req.params.id}`;
  const existing = existingRows[0];
  const { rowCount } = await sql`
    DELETE FROM loot_records WHERE id = ${req.params.recordId} AND session_id = ${req.params.id}
  `;
  if (!rowCount) return res.status(404).json({ error: 'record not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'loot_record',
    entityId: req.params.recordId,
    description: `Removed loot "${existing?.item}"`,
    before: existing ? lootRecordSnapshot(existing) : undefined,
  });
  res.status(204).end();
});

app.get('/api/caves', async (req, res) => {
  const { rows } = await sql`SELECT * FROM cave_sessions ORDER BY created_at ASC`;
  const recordsMap = await fetchCaveRecords(rows.map((r) => r.id));
  res.json(rows.map((row) => serializeCaveSession(row, recordsMap.get(row.id))));
});

app.get('/api/caves/:id', async (req, res) => {
  const { rows } = await sql`SELECT * FROM cave_sessions WHERE id = ${req.params.id}`;
  if (!rows[0]) return res.status(404).json({ error: 'cave date not found' });
  const recordsMap = await fetchCaveRecords([rows[0].id]);
  res.json(serializeCaveSession(rows[0], recordsMap.get(rows[0].id)));
});

app.post('/api/caves', async (req, res) => {
  const { date, run, notes } = req.body || {};
  if (!date) return res.status(400).json({ error: 'date is required' });

  const id = crypto.randomUUID();
  const { rows } = await sql`
    INSERT INTO cave_sessions (id, date, run, notes)
    VALUES (${id}, ${date}, ${(run || '').trim()}, ${(notes || '').trim()})
    RETURNING *
  `;
  await logActivity(req, {
    action: 'create',
    entityType: 'cave_session',
    entityId: rows[0].id,
    description: `Logged a cave boss run: ${rows[0].date}${rows[0].run ? ` (${rows[0].run})` : ''}`,
    after: { date: rows[0].date, run: rows[0].run, notes: rows[0].notes },
  });
  res.status(201).json(serializeCaveSession(rows[0], []));
});

// Footer note on a Discord record changed from the website.
const WEBSITE_EDIT_NOTE = '✏️ edited on the website';

app.put('/api/caves/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM cave_sessions WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'cave date not found' });

  const { date, run, notes, attendees } = req.body || {};
  if (date !== undefined && !date) return res.status(400).json({ error: 'date cannot be empty' });
  if (attendees !== undefined && (!Array.isArray(attendees) || !attendees.every((a) => typeof a === 'string'))) {
    return res.status(400).json({ error: 'attendees must be an array of member ids' });
  }

  const nextDate = date !== undefined ? date : existing.date;
  const nextRun = run !== undefined ? run.trim() : existing.run;
  const nextNotes = notes !== undefined ? notes.trim() : existing.notes;
  const nextAttendees = attendees !== undefined ? attendees : existing.attendees;

  const { rows } = await sql`
    UPDATE cave_sessions
    SET date = ${nextDate}, run = ${nextRun}, notes = ${nextNotes}, attendees = ${JSON.stringify(nextAttendees)}
    WHERE id = ${req.params.id}
    RETURNING *
  `;
  const recordsMap = await fetchCaveRecords([rows[0].id]);
  const [beforeAttendees, afterAttendees] = await Promise.all([
    memberNamesForIds(existing.attendees || []),
    memberNamesForIds(rows[0].attendees || []),
  ]);
  await logActivity(req, {
    action: 'update',
    entityType: 'cave_session',
    entityId: rows[0].id,
    description: `Updated cave boss run: ${rows[0].date}${rows[0].run ? ` (${rows[0].run})` : ''} — ${rows[0].attendees.length} attendee(s)`,
    before: { date: existing.date, run: existing.run, notes: existing.notes, attendees: beforeAttendees },
    after: { date: rows[0].date, run: rows[0].run, notes: rows[0].notes, attendees: afterAttendees },
  });
  // The Discord record shows the change too (in the background).
  refreshRecord(rows[0].id, WEBSITE_EDIT_NOTE);
  res.json(serializeCaveSession(rows[0], recordsMap.get(rows[0].id)));
});

app.delete('/api/caves/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT date, run, notes FROM cave_sessions WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  const { rowCount } = await sql`DELETE FROM cave_sessions WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'cave date not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'cave_session',
    entityId: req.params.id,
    description: 'Deleted a cave boss run',
    before: existing ? { date: existing.date, run: existing.run, notes: existing.notes } : undefined,
  });
  res.status(204).end();
});

app.post('/api/caves/:id/records', async (req, res) => {
  const { rows: sessionRows } = await sql`SELECT id FROM cave_sessions WHERE id = ${req.params.id}`;
  if (!sessionRows[0]) return res.status(404).json({ error: 'cave date not found' });

  const { item, quantity, notes, soldPrice, buyer } = req.body || {};
  if (!item || !item.trim()) return res.status(400).json({ error: 'item is required' });
  const qty = quantity === undefined || quantity === '' ? 1 : Number(quantity);
  if (Number.isNaN(qty) || qty < 1) {
    return res.status(400).json({ error: 'quantity must be a positive number' });
  }
  const price = soldPrice === undefined || soldPrice === '' ? 0 : Number(soldPrice);
  if (Number.isNaN(price) || price < 0) {
    return res.status(400).json({ error: 'sold price must be zero or a positive number' });
  }

  const id = crypto.randomUUID();
  const trimmedNotes = (notes || '').trim();
  const trimmedItem = item.trim();
  const trimmedBuyer = (buyer || '').trim();
  const { rows } = await sql`
    INSERT INTO cave_records (id, session_id, item, quantity, notes, sold_price, buyer)
    VALUES (${id}, ${req.params.id}, ${trimmedItem}, ${qty}, ${trimmedNotes}, ${price}, ${trimmedBuyer})
    RETURNING *
  `;
  const row = rows[0];
  await logActivity(req, { action: 'create', entityType: 'cave_record', entityId: row.id, description: `Added cave loot "${row.item}" (x${row.quantity})`, after: caveRecordSnapshot(row) });
  refreshRecord(req.params.id, WEBSITE_EDIT_NOTE);
  res.status(201).json({
    id: row.id,
    item: row.item,
    quantity: Number(row.quantity),
    notes: row.notes,
    soldPrice: Number(row.sold_price),
    buyer: row.buyer,
    createdAt: row.created_at,
  });
});

app.put('/api/caves/:id/records/:recordId', async (req, res) => {
  const { rows: sessionRows } = await sql`SELECT id FROM cave_sessions WHERE id = ${req.params.id}`;
  if (!sessionRows[0]) return res.status(404).json({ error: 'cave date not found' });

  const { rows: recordRows } = await sql`
    SELECT * FROM cave_records WHERE id = ${req.params.recordId} AND session_id = ${req.params.id}
  `;
  const existing = recordRows[0];
  if (!existing) return res.status(404).json({ error: 'record not found' });

  const { item, quantity, notes, soldPrice, buyer } = req.body || {};

  let nextItem = existing.item;
  if (item !== undefined) {
    if (!item.trim()) return res.status(400).json({ error: 'item cannot be empty' });
    nextItem = item.trim();
  }

  let nextQuantity = existing.quantity;
  if (quantity !== undefined) {
    const qty = Number(quantity);
    if (Number.isNaN(qty) || qty < 1) return res.status(400).json({ error: 'quantity must be a positive number' });
    nextQuantity = qty;
  }

  let nextSoldPrice = existing.sold_price;
  if (soldPrice !== undefined) {
    const price = soldPrice === '' ? 0 : Number(soldPrice);
    if (Number.isNaN(price) || price < 0) return res.status(400).json({ error: 'sold price must be zero or a positive number' });
    nextSoldPrice = price;
  }

  const nextBuyer = buyer !== undefined ? buyer.trim() : existing.buyer;
  const nextNotes = notes !== undefined ? notes.trim() : existing.notes;

  const { rows } = await sql`
    UPDATE cave_records
    SET item = ${nextItem}, quantity = ${nextQuantity}, notes = ${nextNotes}, sold_price = ${nextSoldPrice}, buyer = ${nextBuyer}
    WHERE id = ${req.params.recordId}
    RETURNING *
  `;
  const row = rows[0];
  await logActivity(req, {
    action: 'update',
    entityType: 'cave_record',
    entityId: row.id,
    description: `Updated cave loot "${row.item}" (x${row.quantity})`,
    before: caveRecordSnapshot(existing),
    after: caveRecordSnapshot(row),
  });
  // Price / buyer aren't on the Discord record; item and quantity are.
  if (row.item !== existing.item || Number(row.quantity) !== Number(existing.quantity)) refreshRecord(req.params.id, WEBSITE_EDIT_NOTE);
  res.json({
    id: row.id,
    item: row.item,
    quantity: Number(row.quantity),
    notes: row.notes,
    soldPrice: Number(row.sold_price),
    buyer: row.buyer,
    createdAt: row.created_at,
  });
});

// Same merge rule the Cave Salary loot table groups by: case-insensitive,
// with surrounding/repeated whitespace ignored.
function caveItemKey(item) {
  return String(item || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function serializeCaveSaleBatch(row) {
  return {
    id: row.id,
    month: row.month,
    itemKey: row.item_key,
    item: row.item,
    quantity: Number(row.quantity),
    diamonds: Number(row.diamonds),
    soldAt: row.sold_at,
  };
}

app.get('/api/cave-sales', async (req, res) => {
  const { month } = req.query;
  if (!/^\d{4}-\d{2}$/.test(month || '')) return res.status(400).json({ error: 'month must be in YYYY-MM format' });
  const { rows } = await sql`SELECT * FROM cave_sale_batches WHERE month = ${month} ORDER BY sold_at DESC`;
  res.json(rows.map(serializeCaveSaleBatch));
});

// Records a sale and fills it oldest-drop-first: every unsold drop of this
// item in the month gets sold_price = diamonds / quantity until the sold
// quantity runs out. A drop only partly covered is split in two -- the
// sold part becomes its own record, the rest stays unsold.
app.post('/api/cave-sales', async (req, res) => {
  const { month, item, quantity, diamonds } = req.body || {};
  if (!/^\d{4}-\d{2}$/.test(month || '')) return res.status(400).json({ error: 'month must be in YYYY-MM format' });
  const itemKey = caveItemKey(item);
  if (!itemKey) return res.status(400).json({ error: 'item is required' });
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty < 1) return res.status(400).json({ error: 'quantity sold must be a whole number of at least 1' });
  const total = Number(diamonds);
  if (!Number.isFinite(total) || total <= 0) return res.status(400).json({ error: 'diamonds must be a positive number' });

  const { rows: unsold } = await sql`
    SELECT r.*
    FROM cave_records r
    JOIN cave_sessions s ON s.id = r.session_id
    WHERE s.date LIKE ${month + '-%'}
      AND r.sold_price = 0
      AND lower(regexp_replace(trim(r.item), '[[:space:]]+', ' ', 'g')) = ${itemKey}
    ORDER BY s.date ASC, COALESCE(s.killed_at, s.created_at) ASC, r.created_at ASC
  `;
  const available = unsold.reduce((sum, r) => sum + Number(r.quantity), 0);
  if (qty > available) {
    return res.status(400).json({ error: `only ${available} unsold left for this item this month` });
  }

  const unitPrice = total / qty;
  const batchId = crypto.randomUUID();
  const { rows: batchRows } = await sql`
    INSERT INTO cave_sale_batches (id, month, item_key, item, quantity, diamonds)
    VALUES (${batchId}, ${month}, ${itemKey}, ${String(item).trim()}, ${qty}, ${total})
    RETURNING *
  `;

  let remaining = qty;
  for (const r of unsold) {
    if (remaining <= 0) break;
    const recordQty = Number(r.quantity);
    if (recordQty <= remaining) {
      await sql`UPDATE cave_records SET sold_price = ${unitPrice}, sale_batch_id = ${batchId} WHERE id = ${r.id}`;
      remaining -= recordQty;
    } else {
      await sql`UPDATE cave_records SET quantity = ${recordQty - remaining} WHERE id = ${r.id}`;
      await sql`
        INSERT INTO cave_records (id, session_id, item, quantity, notes, sold_price, buyer, sale_batch_id)
        VALUES (${crypto.randomUUID()}, ${r.session_id}, ${r.item}, ${remaining}, ${r.notes}, ${unitPrice}, ${r.buyer}, ${batchId})
      `;
      remaining = 0;
    }
  }

  const batch = serializeCaveSaleBatch(batchRows[0]);
  await logActivity(req, {
    action: 'create',
    entityType: 'cave_sale',
    entityId: batchId,
    description: `Recorded a sale of ${qty} "${batch.item}" for ${total} diamonds (${month})`,
    after: batch,
  });
  res.status(201).json(batch);
});

// Undoes a sale: every drop it marked sold goes back to unsold (price 0).
app.delete('/api/cave-sales/:id', async (req, res) => {
  const { rows } = await sql`SELECT * FROM cave_sale_batches WHERE id = ${req.params.id}`;
  if (!rows[0]) return res.status(404).json({ error: 'sale not found' });
  await sql`UPDATE cave_records SET sold_price = 0, sale_batch_id = NULL WHERE sale_batch_id = ${req.params.id}`;
  await sql`DELETE FROM cave_sale_batches WHERE id = ${req.params.id}`;
  const batch = serializeCaveSaleBatch(rows[0]);
  await logActivity(req, {
    action: 'delete',
    entityType: 'cave_sale',
    entityId: batch.id,
    description: `Removed a sale of ${batch.quantity} "${batch.item}" (${batch.month})`,
    before: batch,
  });
  res.status(204).end();
});

app.delete('/api/caves/:id/records/:recordId', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM cave_records WHERE id = ${req.params.recordId} AND session_id = ${req.params.id}`;
  const existing = existingRows[0];
  const { rowCount } = await sql`
    DELETE FROM cave_records WHERE id = ${req.params.recordId} AND session_id = ${req.params.id}
  `;
  if (!rowCount) return res.status(404).json({ error: 'record not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'cave_record',
    entityId: req.params.recordId,
    description: `Removed cave loot "${existing?.item}"`,
    before: existing ? caveRecordSnapshot(existing) : undefined,
  });
  refreshRecord(req.params.id, WEBSITE_EDIT_NOTE);
  res.status(204).end();
});

function serializeSalaryFee(row) {
  return {
    id: row.id,
    month: row.month,
    name: row.name,
    memberId: row.member_id,
    percent: Number(row.percent),
    createdAt: row.created_at,
  };
}

app.get('/api/salary-fees', async (req, res) => {
  const { month } = req.query;
  if (!month) return res.status(400).json({ error: 'month is required' });
  const { rows } = await sql`SELECT * FROM cave_salary_fees WHERE month = ${month} ORDER BY created_at ASC`;
  res.json(rows.map(serializeSalaryFee));
});

app.post('/api/salary-fees', async (req, res) => {
  const { month, name, memberId, percent } = req.body || {};
  if (!month) return res.status(400).json({ error: 'month is required' });
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  const pct = Number(percent);
  if (Number.isNaN(pct) || pct < 0 || pct > 100) {
    return res.status(400).json({ error: 'percent must be between 0 and 100' });
  }

  let member = null;
  if (memberId) {
    const { rows: memberRows } = await sql`SELECT id, name FROM members WHERE id = ${memberId}`;
    member = memberRows[0];
    if (!member) return res.status(400).json({ error: 'member does not exist' });
  }

  const id = crypto.randomUUID();
  const { rows } = await sql`
    INSERT INTO cave_salary_fees (id, month, name, member_id, percent)
    VALUES (${id}, ${month}, ${name.trim()}, ${member ? member.id : null}, ${pct})
    RETURNING *
  `;
  await logActivity(req, {
    action: 'create',
    entityType: 'salary_fee',
    entityId: rows[0].id,
    description: `Added ${pct}% accounting fee for "${rows[0].name}" (${month})`,
    after: { month: rows[0].month, name: rows[0].name, percent: Number(rows[0].percent) },
  });
  res.status(201).json(serializeSalaryFee(rows[0]));
});

app.delete('/api/salary-fees/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT month, name, percent FROM cave_salary_fees WHERE id = ${req.params.id}`;
  const { rowCount } = await sql`DELETE FROM cave_salary_fees WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'fee entry not found' });
  const removed = existingRows[0];
  await logActivity(req, {
    action: 'delete',
    entityType: 'salary_fee',
    entityId: req.params.id,
    description: removed ? `Removed ${removed.percent}% accounting fee for "${removed.name}" (${removed.month})` : 'Removed an accounting fee',
    before: removed ? { month: removed.month, name: removed.name, percent: Number(removed.percent) } : undefined,
  });
  res.status(204).end();
});

app.get('/api/salary-paid', async (req, res) => {
  const { month } = req.query;
  if (!month) return res.status(400).json({ error: 'month is required' });
  const { rows } = await sql`SELECT member_id FROM cave_salary_paid WHERE month = ${month}`;
  res.json(rows.map((r) => r.member_id));
});

app.post('/api/salary-paid', async (req, res) => {
  const { month, memberId } = req.body || {};
  if (!month || !memberId) return res.status(400).json({ error: 'month and memberId are required' });
  const { rows: memberRows } = await sql`SELECT id, name FROM members WHERE id = ${memberId}`;
  if (!memberRows[0]) return res.status(400).json({ error: 'member does not exist' });

  const id = crypto.randomUUID();
  await sql`
    INSERT INTO cave_salary_paid (id, month, member_id)
    VALUES (${id}, ${month}, ${memberId})
    ON CONFLICT (month, member_id) DO NOTHING
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'salary_paid',
    entityId: memberId,
    description: `Marked "${memberRows[0].name}" as paid for ${month}`,
    before: { paid: false },
    after: { paid: true },
  });
  res.status(201).json({ month, memberId });
});

app.delete('/api/salary-paid', async (req, res) => {
  const { month, memberId } = req.query;
  if (!month || !memberId) return res.status(400).json({ error: 'month and memberId are required' });
  await sql`DELETE FROM cave_salary_paid WHERE month = ${month} AND member_id = ${memberId}`;
  await logActivity(req, { action: 'update', entityType: 'salary_paid', entityId: memberId, description: `Unmarked a member as paid for ${month}`, before: { paid: true }, after: { paid: false } });
  res.status(204).end();
});

app.get('/api/world-dungeon-sessions', async (req, res) => {
  const { rows } = await sql`SELECT * FROM world_dungeon_sessions ORDER BY created_at ASC`;
  const recordsMap = await fetchWorldDungeonRecords(rows.map((r) => r.id));
  res.json(rows.map((row) => serializeWorldDungeonSession(row, recordsMap.get(row.id))));
});

app.post('/api/world-dungeon-sessions', async (req, res) => {
  const { date, run, notes, diamondReward } = req.body || {};
  if (!date) return res.status(400).json({ error: 'date is required' });
  const nextDiamondReward = diamondReward !== undefined ? Number(diamondReward) : 0;
  if (Number.isNaN(nextDiamondReward) || nextDiamondReward < 0) {
    return res.status(400).json({ error: 'diamondReward must be zero or a positive number' });
  }

  const id = crypto.randomUUID();
  const { rows } = await sql`
    INSERT INTO world_dungeon_sessions (id, date, run, notes, diamond_reward)
    VALUES (${id}, ${date}, ${(run || '').trim()}, ${(notes || '').trim()}, ${nextDiamondReward})
    RETURNING *
  `;
  await logActivity(req, {
    action: 'create',
    entityType: 'world_dungeon_session',
    entityId: rows[0].id,
    description: `Logged a World Dungeon run: ${rows[0].date}${rows[0].run ? ` (${rows[0].run})` : ''}`,
    after: { date: rows[0].date, run: rows[0].run, notes: rows[0].notes, diamondReward: nextDiamondReward },
  });
  res.status(201).json(serializeWorldDungeonSession(rows[0], []));
});

app.put('/api/world-dungeon-sessions/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM world_dungeon_sessions WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: 'World Dungeon date not found' });

  const { date, run, notes, attendees, diamondReward } = req.body || {};
  if (date !== undefined && !date) return res.status(400).json({ error: 'date cannot be empty' });
  if (attendees !== undefined && (!Array.isArray(attendees) || !attendees.every((a) => typeof a === 'string'))) {
    return res.status(400).json({ error: 'attendees must be an array of member ids' });
  }
  if (diamondReward !== undefined && (Number.isNaN(Number(diamondReward)) || Number(diamondReward) < 0)) {
    return res.status(400).json({ error: 'diamondReward must be zero or a positive number' });
  }

  const nextDate = date !== undefined ? date : existing.date;
  const nextRun = run !== undefined ? run.trim() : existing.run;
  const nextNotes = notes !== undefined ? notes.trim() : existing.notes;
  const nextAttendees = attendees !== undefined ? attendees : existing.attendees;
  const nextDiamondReward = diamondReward !== undefined ? Number(diamondReward) : Number(existing.diamond_reward);

  const { rows } = await sql`
    UPDATE world_dungeon_sessions
    SET date = ${nextDate}, run = ${nextRun}, notes = ${nextNotes}, attendees = ${JSON.stringify(nextAttendees)}, diamond_reward = ${nextDiamondReward}
    WHERE id = ${req.params.id}
    RETURNING *
  `;
  const recordsMap = await fetchWorldDungeonRecords([rows[0].id]);
  const [beforeAttendees, afterAttendees] = await Promise.all([
    memberNamesForIds(existing.attendees || []),
    memberNamesForIds(rows[0].attendees || []),
  ]);
  await logActivity(req, {
    action: 'update',
    entityType: 'world_dungeon_session',
    entityId: rows[0].id,
    description: `Updated World Dungeon run: ${rows[0].date}${rows[0].run ? ` (${rows[0].run})` : ''} — ${rows[0].attendees.length} attendee(s)`,
    before: { date: existing.date, run: existing.run, notes: existing.notes, attendees: beforeAttendees },
    after: { date: rows[0].date, run: rows[0].run, notes: rows[0].notes, attendees: afterAttendees },
  });
  res.json(serializeWorldDungeonSession(rows[0], recordsMap.get(rows[0].id)));
});

app.delete('/api/world-dungeon-sessions/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT date, run, notes FROM world_dungeon_sessions WHERE id = ${req.params.id}`;
  const existing = existingRows[0];
  const { rowCount } = await sql`DELETE FROM world_dungeon_sessions WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'World Dungeon date not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'world_dungeon_session',
    entityId: req.params.id,
    description: 'Deleted a World Dungeon run',
    before: existing ? { date: existing.date, run: existing.run, notes: existing.notes } : undefined,
  });
  res.status(204).end();
});

app.post('/api/world-dungeon-sessions/:id/records', async (req, res) => {
  const { rows: sessionRows } = await sql`SELECT id FROM world_dungeon_sessions WHERE id = ${req.params.id}`;
  if (!sessionRows[0]) return res.status(404).json({ error: 'World Dungeon date not found' });

  const { item, quantity, notes, soldPrice, buyer } = req.body || {};
  if (!item || !item.trim()) return res.status(400).json({ error: 'item is required' });
  const qty = quantity === undefined || quantity === '' ? 1 : Number(quantity);
  if (Number.isNaN(qty) || qty < 1) {
    return res.status(400).json({ error: 'quantity must be a positive number' });
  }
  const price = soldPrice === undefined || soldPrice === '' ? 0 : Number(soldPrice);
  if (Number.isNaN(price) || price < 0) {
    return res.status(400).json({ error: 'sold price must be zero or a positive number' });
  }

  const id = crypto.randomUUID();
  const trimmedNotes = (notes || '').trim();
  const trimmedItem = item.trim();
  const trimmedBuyer = (buyer || '').trim();
  const { rows } = await sql`
    INSERT INTO world_dungeon_records (id, session_id, item, quantity, notes, sold_price, buyer)
    VALUES (${id}, ${req.params.id}, ${trimmedItem}, ${qty}, ${trimmedNotes}, ${price}, ${trimmedBuyer})
    RETURNING *
  `;
  const row = rows[0];
  await logActivity(req, { action: 'create', entityType: 'world_dungeon_record', entityId: row.id, description: `Added World Dungeon loot "${row.item}" (x${row.quantity})`, after: worldDungeonRecordSnapshot(row) });
  res.status(201).json({
    id: row.id,
    item: row.item,
    quantity: Number(row.quantity),
    notes: row.notes,
    soldPrice: Number(row.sold_price),
    buyer: row.buyer,
    createdAt: row.created_at,
  });
});

app.put('/api/world-dungeon-sessions/:id/records/:recordId', async (req, res) => {
  const { rows: sessionRows } = await sql`SELECT id FROM world_dungeon_sessions WHERE id = ${req.params.id}`;
  if (!sessionRows[0]) return res.status(404).json({ error: 'World Dungeon date not found' });

  const { rows: recordRows } = await sql`
    SELECT * FROM world_dungeon_records WHERE id = ${req.params.recordId} AND session_id = ${req.params.id}
  `;
  const existing = recordRows[0];
  if (!existing) return res.status(404).json({ error: 'record not found' });

  const { item, quantity, notes, soldPrice, buyer } = req.body || {};

  let nextItem = existing.item;
  if (item !== undefined) {
    if (!item.trim()) return res.status(400).json({ error: 'item cannot be empty' });
    nextItem = item.trim();
  }

  let nextQuantity = existing.quantity;
  if (quantity !== undefined) {
    const qty = Number(quantity);
    if (Number.isNaN(qty) || qty < 1) return res.status(400).json({ error: 'quantity must be a positive number' });
    nextQuantity = qty;
  }

  let nextSoldPrice = existing.sold_price;
  if (soldPrice !== undefined) {
    const price = soldPrice === '' ? 0 : Number(soldPrice);
    if (Number.isNaN(price) || price < 0) return res.status(400).json({ error: 'sold price must be zero or a positive number' });
    nextSoldPrice = price;
  }

  const nextBuyer = buyer !== undefined ? buyer.trim() : existing.buyer;
  const nextNotes = notes !== undefined ? notes.trim() : existing.notes;

  const { rows } = await sql`
    UPDATE world_dungeon_records
    SET item = ${nextItem}, quantity = ${nextQuantity}, notes = ${nextNotes}, sold_price = ${nextSoldPrice}, buyer = ${nextBuyer}
    WHERE id = ${req.params.recordId}
    RETURNING *
  `;
  const row = rows[0];
  await logActivity(req, {
    action: 'update',
    entityType: 'world_dungeon_record',
    entityId: row.id,
    description: `Updated World Dungeon loot "${row.item}" (x${row.quantity})`,
    before: worldDungeonRecordSnapshot(existing),
    after: worldDungeonRecordSnapshot(row),
  });
  res.json({
    id: row.id,
    item: row.item,
    quantity: Number(row.quantity),
    notes: row.notes,
    soldPrice: Number(row.sold_price),
    buyer: row.buyer,
    createdAt: row.created_at,
  });
});

app.delete('/api/world-dungeon-sessions/:id/records/:recordId', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT * FROM world_dungeon_records WHERE id = ${req.params.recordId} AND session_id = ${req.params.id}`;
  const existing = existingRows[0];
  const { rowCount } = await sql`
    DELETE FROM world_dungeon_records WHERE id = ${req.params.recordId} AND session_id = ${req.params.id}
  `;
  if (!rowCount) return res.status(404).json({ error: 'record not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'world_dungeon_record',
    entityId: req.params.recordId,
    description: `Removed World Dungeon loot "${existing?.item}"`,
    before: existing ? worldDungeonRecordSnapshot(existing) : undefined,
  });
  res.status(204).end();
});

// Flat per-member multiplier (not month-scoped — see world_dungeon_multipliers
// in lib/db.js). Members without a row default to 1 in the response.
app.get('/api/world-dungeon-multipliers', async (req, res) => {
  const { rows } = await sql`SELECT member_id, multiplier FROM world_dungeon_multipliers`;
  res.json(rows.map((r) => ({ memberId: r.member_id, multiplier: Number(r.multiplier) })));
});

// Standing crow (🐦‍⬛) -> PHP conversion rate, e.g. 33 means 1 crow = ₱33.
app.get('/api/world-dungeon-settings', async (req, res) => {
  const { rows } = await sql`SELECT php_per_crow FROM world_dungeon_settings WHERE id = 1`;
  res.json({ phpPerCrow: Number(rows[0]?.php_per_crow || 0) });
});

app.put('/api/world-dungeon-settings', async (req, res) => {
  const { phpPerCrow } = req.body || {};
  const value = Number(phpPerCrow);
  if (Number.isNaN(value) || value < 0) return res.status(400).json({ error: 'phpPerCrow must be zero or a positive number' });

  await sql`
    INSERT INTO world_dungeon_settings (id, php_per_crow, updated_at) VALUES (1, ${value}, now())
    ON CONFLICT (id) DO UPDATE SET php_per_crow = ${value}, updated_at = now()
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'world_dungeon_settings',
    entityId: '1',
    description: `Set World Dungeon crow → PHP rate to ₱${value} per crow`,
    after: { phpPerCrow: value },
  });
  res.json({ phpPerCrow: value });
});

// Standing per-member "has GCash on file" flag -- not month-scoped, same
// shape as the multiplier table above.
app.get('/api/world-dungeon-gcash', async (req, res) => {
  const { rows } = await sql`SELECT member_id, has_gcash FROM world_dungeon_gcash`;
  res.json(rows.map((r) => ({ memberId: r.member_id, hasGcash: r.has_gcash })));
});

app.put('/api/world-dungeon-gcash/:memberId', async (req, res) => {
  const { hasGcash } = req.body || {};
  const { rows: memberRows } = await sql`SELECT id, name FROM members WHERE id = ${req.params.memberId}`;
  if (!memberRows[0]) return res.status(400).json({ error: 'member does not exist' });

  const value = !!hasGcash;
  await sql`
    INSERT INTO world_dungeon_gcash (member_id, has_gcash, updated_at) VALUES (${req.params.memberId}, ${value}, now())
    ON CONFLICT (member_id) DO UPDATE SET has_gcash = ${value}, updated_at = now()
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'world_dungeon_gcash',
    entityId: req.params.memberId,
    description: `Marked "${memberRows[0].name}" as ${value ? 'having' : 'not having'} GCash on file`,
    after: { hasGcash: value },
  });
  res.json({ memberId: req.params.memberId, hasGcash: value });
});

app.put('/api/world-dungeon-multipliers/:memberId', async (req, res) => {
  const { multiplier } = req.body || {};
  const value = Number(multiplier);
  if (Number.isNaN(value) || value < 0) return res.status(400).json({ error: 'multiplier must be zero or a positive number' });

  const { rows: memberRows } = await sql`SELECT id, name FROM members WHERE id = ${req.params.memberId}`;
  if (!memberRows[0]) return res.status(400).json({ error: 'member does not exist' });

  await sql`
    INSERT INTO world_dungeon_multipliers (member_id, multiplier, updated_at)
    VALUES (${req.params.memberId}, ${value}, now())
    ON CONFLICT (member_id) DO UPDATE SET multiplier = ${value}, updated_at = now()
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'world_dungeon_multiplier',
    entityId: req.params.memberId,
    description: `Set World Dungeon multiplier for "${memberRows[0].name}" to ${value}×`,
    after: { multiplier: value },
  });
  res.json({ memberId: req.params.memberId, multiplier: value });
});

// PVP Attendance Bonus -- a standing (not month-scoped) rolling list of
// recent PVP/crusade dates. See world_dungeon_pvp_dates in lib/db.js for how
// this scales into each member's effective World Dungeon multiplier.
app.get('/api/world-dungeon-pvp-dates', async (req, res) => {
  const { rows } = await sql`SELECT id, date FROM world_dungeon_pvp_dates ORDER BY date ASC`;
  res.json(rows.map((r) => ({ id: r.id, date: r.date })));
});

app.post('/api/world-dungeon-pvp-dates', async (req, res) => {
  const { date } = req.body || {};
  if (!date) return res.status(400).json({ error: 'date is required' });

  const id = crypto.randomUUID();
  await sql`INSERT INTO world_dungeon_pvp_dates (id, date) VALUES (${id}, ${date})`;
  await logActivity(req, { action: 'create', entityType: 'world_dungeon_pvp_date', entityId: id, description: `Added PVP attendance date ${date}`, after: { date } });
  res.status(201).json({ id, date });
});

app.delete('/api/world-dungeon-pvp-dates/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT date FROM world_dungeon_pvp_dates WHERE id = ${req.params.id}`;
  const { rowCount } = await sql`DELETE FROM world_dungeon_pvp_dates WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'PVP date not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'world_dungeon_pvp_date',
    entityId: req.params.id,
    description: `Removed PVP attendance date ${existingRows[0]?.date}`,
    before: existingRows[0] ? { date: existingRows[0].date } : undefined,
  });
  res.status(204).end();
});

app.get('/api/world-dungeon-pvp-attendance', async (req, res) => {
  const { rows } = await sql`SELECT pvp_date_id, member_id, attended FROM world_dungeon_pvp_attendance`;
  res.json(rows.map((r) => ({ pvpDateId: r.pvp_date_id, memberId: r.member_id, attended: r.attended })));
});

app.put('/api/world-dungeon-pvp-attendance', async (req, res) => {
  const { pvpDateId, memberId, attended } = req.body || {};
  if (!pvpDateId || !memberId) return res.status(400).json({ error: 'pvpDateId and memberId are required' });

  const { rows: dateRows } = await sql`SELECT date FROM world_dungeon_pvp_dates WHERE id = ${pvpDateId}`;
  if (!dateRows[0]) return res.status(400).json({ error: 'PVP date does not exist' });
  const { rows: memberRows } = await sql`SELECT name FROM members WHERE id = ${memberId}`;
  if (!memberRows[0]) return res.status(400).json({ error: 'member does not exist' });

  const value = !!attended;
  await sql`
    INSERT INTO world_dungeon_pvp_attendance (id, pvp_date_id, member_id, attended)
    VALUES (${crypto.randomUUID()}, ${pvpDateId}, ${memberId}, ${value})
    ON CONFLICT (pvp_date_id, member_id) DO UPDATE SET attended = ${value}
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'world_dungeon_pvp_attendance',
    entityId: memberId,
    description: `Marked "${memberRows[0].name}" ${value ? 'attended' : 'absent'} for PVP on ${dateRows[0].date}`,
    after: { pvpDateId, attended: value },
  });
  res.json({ pvpDateId, memberId, attended: value });
});

function serializeWorldDungeonSalaryFee(row) {
  return {
    id: row.id,
    month: row.month,
    name: row.name,
    memberId: row.member_id,
    percent: Number(row.percent),
    createdAt: row.created_at,
  };
}

app.get('/api/world-dungeon-salary-fees', async (req, res) => {
  const { month } = req.query;
  if (!month) return res.status(400).json({ error: 'month is required' });
  const { rows } = await sql`SELECT * FROM world_dungeon_salary_fees WHERE month = ${month} ORDER BY created_at ASC`;
  res.json(rows.map(serializeWorldDungeonSalaryFee));
});

app.post('/api/world-dungeon-salary-fees', async (req, res) => {
  const { month, name, memberId, percent } = req.body || {};
  if (!month) return res.status(400).json({ error: 'month is required' });
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  const pct = Number(percent);
  if (Number.isNaN(pct) || pct < 0 || pct > 100) {
    return res.status(400).json({ error: 'percent must be between 0 and 100' });
  }

  let member = null;
  if (memberId) {
    const { rows: memberRows } = await sql`SELECT id, name FROM members WHERE id = ${memberId}`;
    member = memberRows[0];
    if (!member) return res.status(400).json({ error: 'member does not exist' });
  }

  const id = crypto.randomUUID();
  const { rows } = await sql`
    INSERT INTO world_dungeon_salary_fees (id, month, name, member_id, percent)
    VALUES (${id}, ${month}, ${name.trim()}, ${member ? member.id : null}, ${pct})
    RETURNING *
  `;
  await logActivity(req, {
    action: 'create',
    entityType: 'world_dungeon_salary_fee',
    entityId: rows[0].id,
    description: `Added ${pct}% accounting fee for "${rows[0].name}" (${month})`,
    after: { month: rows[0].month, name: rows[0].name, percent: Number(rows[0].percent) },
  });
  res.status(201).json(serializeWorldDungeonSalaryFee(rows[0]));
});

app.delete('/api/world-dungeon-salary-fees/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT month, name, percent FROM world_dungeon_salary_fees WHERE id = ${req.params.id}`;
  const { rowCount } = await sql`DELETE FROM world_dungeon_salary_fees WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'fee entry not found' });
  const removed = existingRows[0];
  await logActivity(req, {
    action: 'delete',
    entityType: 'world_dungeon_salary_fee',
    entityId: req.params.id,
    description: removed ? `Removed ${removed.percent}% accounting fee for "${removed.name}" (${removed.month})` : 'Removed an accounting fee',
    before: removed ? { month: removed.month, name: removed.name, percent: Number(removed.percent) } : undefined,
  });
  res.status(204).end();
});

app.get('/api/world-dungeon-salary-paid', async (req, res) => {
  const { month } = req.query;
  if (!month) return res.status(400).json({ error: 'month is required' });
  const { rows } = await sql`SELECT member_id FROM world_dungeon_salary_paid WHERE month = ${month}`;
  res.json(rows.map((r) => r.member_id));
});

app.post('/api/world-dungeon-salary-paid', async (req, res) => {
  const { month, memberId } = req.body || {};
  if (!month || !memberId) return res.status(400).json({ error: 'month and memberId are required' });
  const { rows: memberRows } = await sql`SELECT id, name FROM members WHERE id = ${memberId}`;
  if (!memberRows[0]) return res.status(400).json({ error: 'member does not exist' });

  const id = crypto.randomUUID();
  await sql`
    INSERT INTO world_dungeon_salary_paid (id, month, member_id)
    VALUES (${id}, ${month}, ${memberId})
    ON CONFLICT (month, member_id) DO NOTHING
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'world_dungeon_salary_paid',
    entityId: memberId,
    description: `Marked "${memberRows[0].name}" as paid for ${month}`,
    before: { paid: false },
    after: { paid: true },
  });
  res.status(201).json({ month, memberId });
});

app.delete('/api/world-dungeon-salary-paid', async (req, res) => {
  const { month, memberId } = req.query;
  if (!month || !memberId) return res.status(400).json({ error: 'month and memberId are required' });
  await sql`DELETE FROM world_dungeon_salary_paid WHERE month = ${month} AND member_id = ${memberId}`;
  await logActivity(req, { action: 'update', entityType: 'world_dungeon_salary_paid', entityId: memberId, description: `Unmarked a member as paid for ${month}`, before: { paid: true }, after: { paid: false } });
  res.status(204).end();
});

app.get('/api/item-send-status', async (req, res) => {
  const { itemName } = req.query;
  if (itemName) {
    const { rows } = await sql`SELECT member_id FROM item_send_status WHERE item_name = ${itemName}`;
    return res.json(rows.map((r) => r.member_id));
  }
  // No itemName -- returns every row across all items, so the Top 20
  // checklist can render one Sent column per item from a single request
  // instead of one round trip per item.
  const { rows } = await sql`SELECT item_name, member_id, created_at FROM item_send_status`;
  res.json(rows.map((r) => ({ itemName: r.item_name, memberId: r.member_id, sentAt: r.created_at })));
});

app.post('/api/item-send-status', async (req, res) => {
  const { itemName, memberId } = req.body || {};
  if (!itemName || !memberId) return res.status(400).json({ error: 'itemName and memberId are required' });
  const { rows: memberRows } = await sql`SELECT id, name FROM members WHERE id = ${memberId}`;
  if (!memberRows[0]) return res.status(400).json({ error: 'member does not exist' });

  const id = crypto.randomUUID();
  await sql`
    INSERT INTO item_send_status (id, item_name, member_id, checked_at)
    VALUES (${id}, ${itemName}, ${memberId}, now())
    ON CONFLICT (item_name, member_id) DO NOTHING
  `;
  const { rows: sentRows } = await sql`SELECT created_at FROM item_send_status WHERE item_name = ${itemName} AND member_id = ${memberId}`;
  await logActivity(req, {
    action: 'update',
    entityType: 'item_send_status',
    entityId: memberId,
    description: `Marked "${memberRows[0].name}" as sent ${itemName}`,
    before: { sent: false },
    after: { sent: true },
  });
  res.status(201).json({ itemName, memberId, sentAt: sentRows[0]?.created_at });
});

app.delete('/api/item-send-status', async (req, res) => {
  const { itemName, memberId } = req.query;
  if (!itemName || !memberId) return res.status(400).json({ error: 'itemName and memberId are required' });
  await sql`DELETE FROM item_send_status WHERE item_name = ${itemName} AND member_id = ${memberId}`;
  await logActivity(req, { action: 'update', entityType: 'item_send_status', entityId: memberId, description: `Unmarked a member as sent ${itemName}`, before: { sent: true }, after: { sent: false } });
  res.status(204).end();
});

app.get('/api/cave-schedule-servers', async (req, res) => {
  const { rows } = await sql`SELECT id, name FROM cave_schedule_servers ORDER BY created_at ASC`;
  res.json(rows.map((r) => ({ id: r.id, name: r.name })));
});

app.post('/api/cave-schedule-servers', async (req, res) => {
  const { name } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  const trimmed = name.trim();
  const { rows: existing } = await sql`SELECT id FROM cave_schedule_servers WHERE LOWER(name) = LOWER(${trimmed})`;
  if (existing.length) return res.status(400).json({ error: 'that server already exists' });

  const id = crypto.randomUUID();
  await sql`INSERT INTO cave_schedule_servers (id, name) VALUES (${id}, ${trimmed})`;
  await logActivity(req, { action: 'create', entityType: 'cave_schedule_server', entityId: id, description: `Added server "${trimmed}"`, after: { name: trimmed } });
  res.status(201).json({ id, name: trimmed });
});

app.delete('/api/cave-schedule-servers/:id', async (req, res) => {
  const { rows: existingRows } = await sql`SELECT name FROM cave_schedule_servers WHERE id = ${req.params.id}`;
  const { rowCount } = await sql`DELETE FROM cave_schedule_servers WHERE id = ${req.params.id}`;
  if (!rowCount) return res.status(404).json({ error: 'server not found' });
  await logActivity(req, {
    action: 'delete',
    entityType: 'cave_schedule_server',
    entityId: req.params.id,
    description: `Removed server "${existingRows[0]?.name}"`,
    before: existingRows[0] ? { name: existingRows[0].name } : undefined,
  });
  res.status(204).end();
});

app.get('/api/cave-schedule', async (req, res) => {
  const { month } = req.query;
  if (!/^\d{4}-\d{2}$/.test(month || '')) return res.status(400).json({ error: 'month must be in YYYY-MM format' });
  const { rows } = await sql`
    SELECT to_char(date, 'YYYY-MM-DD') AS date, server_name FROM cave_schedule
    WHERE to_char(date, 'YYYY-MM') = ${month}
    ORDER BY date ASC
  `;
  res.json(rows.map((r) => ({ date: r.date, serverName: r.server_name })));
});

app.put('/api/cave-schedule/:date', async (req, res) => {
  const { date } = req.params;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date must be in YYYY-MM-DD format' });
  const { serverName } = req.body || {};
  const { rows: existingRows } = await sql`SELECT server_name FROM cave_schedule WHERE date = ${date}`;
  const before = existingRows[0] ? { serverName: existingRows[0].server_name } : { serverName: null };

  if (!serverName || !serverName.trim()) {
    await sql`DELETE FROM cave_schedule WHERE date = ${date}`;
    await logActivity(req, { action: 'update', entityType: 'cave_schedule', entityId: date, description: `Cleared the scheduled server for ${date}`, before, after: { serverName: null } });
    return res.status(204).end();
  }

  const trimmed = serverName.trim();
  await sql`
    INSERT INTO cave_schedule (date, server_name) VALUES (${date}, ${trimmed})
    ON CONFLICT (date) DO UPDATE SET server_name = ${trimmed}
  `;
  await logActivity(req, { action: 'update', entityType: 'cave_schedule', entityId: date, description: `Set ${date}'s server to "${trimmed}"`, before, after: { serverName: trimmed } });
  res.json({ date, serverName: trimmed });
});

// Overwrites an entire month's schedule with an evenly-rotating assignment —
// day 1 of the month gets serverOrder[0], day 2 gets serverOrder[1], and so
// on, wrapping back to serverOrder[0] once it reaches the end of the list.
// Bulk (not per-date PUTs) so it's one confirm-and-apply action, and one
// activity-log entry, instead of 28-31 individual ones.
app.post('/api/cave-schedule/apply-evenly', async (req, res) => {
  const { month, serverOrder } = req.body || {};
  if (!/^\d{4}-\d{2}$/.test(month || '')) return res.status(400).json({ error: 'month must be in YYYY-MM format' });
  if (!Array.isArray(serverOrder) || serverOrder.length < 1 || !serverOrder.every((s) => typeof s === 'string' && s.trim())) {
    return res.status(400).json({ error: 'serverOrder must be a non-empty array of server names' });
  }

  const [year, monthNum] = month.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const assignments = [];
  for (let day = 1; day <= daysInMonth; day++) {
    const date = `${month}-${String(day).padStart(2, '0')}`;
    const serverName = serverOrder[(day - 1) % serverOrder.length].trim();
    assignments.push({ date, serverName });
  }

  for (const a of assignments) {
    await sql`
      INSERT INTO cave_schedule (date, server_name) VALUES (${a.date}, ${a.serverName})
      ON CONFLICT (date) DO UPDATE SET server_name = ${a.serverName}
    `;
  }

  await logActivity(req, {
    action: 'update',
    entityType: 'cave_schedule',
    entityId: month,
    description: `Applied an evenly-rotating schedule for ${month} (${serverOrder.join(' → ')})`,
  });
  res.json({ month, assignments });
});

// ---------- World Dungeon Schedule ----------
// Fixed weekly cadence (every Thursday and Sunday), fixed pair of bosses --
// unlike Cave Schedule's servers, the dungeon names themselves aren't a
// managed list, just these two constants. Guild picklist is shared with
// Cave Schedule via cave_schedule_servers (see the comment in lib/db.js).

const WORLD_DUNGEON_NAMES = ['Hisharat', 'Chantarat'];

app.get('/api/world-dungeon-schedule', async (req, res) => {
  const { from } = req.query;
  const fromDate = /^\d{4}-\d{2}-\d{2}$/.test(from || '') ? from : null;
  const { rows } = fromDate
    ? await sql`
        SELECT to_char(date, 'YYYY-MM-DD') AS date, dungeon, guild_name FROM world_dungeon_schedule
        WHERE date >= ${fromDate}
        ORDER BY date ASC, dungeon ASC
      `
    : await sql`
        SELECT to_char(date, 'YYYY-MM-DD') AS date, dungeon, guild_name FROM world_dungeon_schedule
        ORDER BY date ASC, dungeon ASC
      `;
  res.json(rows.map((r) => ({ date: r.date, dungeon: r.dungeon, guildName: r.guild_name })));
});

app.put('/api/world-dungeon-schedule/:date/:dungeon', async (req, res) => {
  const { date, dungeon } = req.params;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date must be in YYYY-MM-DD format' });
  if (!WORLD_DUNGEON_NAMES.includes(dungeon)) return res.status(400).json({ error: `dungeon must be one of: ${WORLD_DUNGEON_NAMES.join(', ')}` });

  const { guildName } = req.body || {};
  const { rows: existingRows } = await sql`SELECT guild_name FROM world_dungeon_schedule WHERE date = ${date} AND dungeon = ${dungeon}`;
  const before = existingRows[0] ? { guildName: existingRows[0].guild_name } : { guildName: null };

  if (!guildName || !guildName.trim()) {
    await sql`DELETE FROM world_dungeon_schedule WHERE date = ${date} AND dungeon = ${dungeon}`;
    await logActivity(req, {
      action: 'update',
      entityType: 'world_dungeon_schedule',
      entityId: `${date}:${dungeon}`,
      description: `Cleared ${dungeon}'s assigned guild for ${date}`,
      before,
      after: { guildName: null },
    });
    return res.status(204).end();
  }

  const trimmed = guildName.trim();
  await sql`
    INSERT INTO world_dungeon_schedule (date, dungeon, guild_name) VALUES (${date}, ${dungeon}, ${trimmed})
    ON CONFLICT (date, dungeon) DO UPDATE SET guild_name = ${trimmed}
  `;
  await logActivity(req, {
    action: 'update',
    entityType: 'world_dungeon_schedule',
    entityId: `${date}:${dungeon}`,
    description: `Assigned ${dungeon} to "${trimmed}" for ${date}`,
    before,
    after: { guildName: trimmed },
  });
  res.json({ date, dungeon, guildName: trimmed });
});

// Resolves the #cave-attendance channel id — an explicit env var wins (same
// pattern as DISCORD_BOSS_CHANNEL_ID) since the by-name lookup only sees
// channels the bot's own channel-list call returns; a channel it can't see
// there but can still read/post in (permission quirks) still works by id.
async function resolveCaveAttendanceChannelId(botToken, guildId) {
  const envChannelId = process.env.DISCORD_CAVE_ATTENDANCE_CHANNEL_ID;
  if (envChannelId) return { channelId: envChannelId };

  const channelsRes = await discordFetch(`https://discord.com/api/v10/guilds/${guildId}/channels`, {
    headers: { Authorization: `Bot ${botToken}` },
  });
  if (!channelsRes.ok) return { error: { status: 502, body: { error: 'failed to list Discord channels', details: await channelsRes.text() } } };

  const channels = await channelsRes.json();
  const channel = channels.find((c) => (c.name || '').toLowerCase() === 'cave-attendance');
  if (!channel) {
    return {
      error: {
        status: 404,
        body: { error: 'no channel named "cave-attendance" found in this Discord server — set DISCORD_CAVE_ATTENDANCE_CHANNEL_ID to its channel ID instead' },
      },
    };
  }
  return { channelId: channel.id };
}

// Matches each message's attendee list against the roster (name/alias,
// fuzzy) and logs attendance onto the matching cave date + boss, creating
// the boss log if it doesn't exist yet. Posts a confirmation back into the
// channel for every session it touches so the match is visible for a human
// to sanity-check, rather than only living in the app. Shared by the
// manual month-scoped sync and the recurring auto-poll below. Skips (and
// never re-confirms) an already-recorded message id in
// cave_attendance_logged_messages UNLESS Discord's own edited_timestamp is
// newer than what was recorded when we last processed it -- someone editing
// an attendance post afterward (e.g. adding a name they forgot) re-merges
// its current attendee list instead of being silently ignored forever.
async function processCaveAttendanceMessages(messages, { channelId, botToken, year }) {
  await ensureSchema();
  const [{ rows: bosses }, { rows: members }, { rows: loggedRows }] = await Promise.all([
    sql`SELECT name FROM boss_timers`,
    sql`SELECT id, name, alias FROM members`,
    sql`SELECT message_id, edited_at, session_id FROM cave_attendance_logged_messages WHERE message_id = ANY(${messages.map((m) => m.id)})`,
  ]);
  const bossNames = bosses.map((b) => b.name).sort((a, b) => b.length - a.length);
  const loggedByMessageId = new Map(loggedRows.map((r) => [r.message_id, r]));

  const results = [];
  for (const msg of messages) {
    const logged = loggedByMessageId.get(msg.id);
    let editedSinceLogged = false;
    if (logged) {
      // Discord itself silently touches a message shortly after it's
      // posted with an attachment (generating embeds/proxy URLs), which can
      // set edited_timestamp on a message nobody actually edited -- that
      // touch-up lands within seconds of the original post, while a real
      // human edit (fixing a typo, adding a forgotten name) happens
      // noticeably later. Requiring a real gap between posted and "edited"
      // filters out the phantom one, which was re-triggering (and
      // re-posting) a confirmation for every attendance message with a
      // screenshot attached.
      const EDIT_GRACE_MS = 2 * 60 * 1000;
      const isMeaningfulEdit =
        !!msg.edited_timestamp && new Date(msg.edited_timestamp).getTime() - new Date(msg.timestamp).getTime() > EDIT_GRACE_MS;
      const editIsNewer = isMeaningfulEdit && (!logged.edited_at || new Date(msg.edited_timestamp) > new Date(logged.edited_at));
      if (!editIsNewer) {
        results.push({ messageId: msg.id, skipped: true, reason: 'already logged' });
        continue;
      }
      // Claims this specific edit transition atomically, the same reason
      // the brand-new-message branch below claims before doing anything
      // else: logged.edited_at above is a stale snapshot, so two
      // overlapping poll runs can both read the same old edited_at and
      // both decide "this is a newer edit" for the same message. The WHERE
      // clause re-checks edited_at against the row's value at UPDATE time,
      // so Postgres's row lock serializes the two attempts -- only the
      // first to commit affects a row, and the loser skips instead of
      // re-posting a confirmation for an edit someone else already handled.
      const { rows: editClaimRows } = await sql`
        UPDATE cave_attendance_logged_messages
        SET edited_at = ${msg.edited_timestamp}
        WHERE message_id = ${msg.id}
          AND (edited_at IS NULL OR edited_at < ${msg.edited_timestamp})
        RETURNING message_id
      `;
      if (!editClaimRows.length) {
        results.push({ messageId: msg.id, skipped: true, reason: 'already logged' });
        continue;
      }
      editedSinceLogged = true;
    }

    // Always logs the boss under its exact Boss Name dropdown spelling (the
    // Boss Timers list), never the poster's own wording -- "hotura" or
    // "Hotura boss" in an explicit "Boss: X" header would otherwise show up
    // as a separate boss everywhere sessions are grouped by name. Falls back
    // to scanning the whole message for a known name when the header is
    // missing or doesn't match one.
    const explicit = parseTimeOfDeathMessage(msg.content, msg.timestamp);
    const bossName =
      (explicit && matchBossByRunName(explicit.bossName, bosses)?.name) ||
      bossNames.find((name) => new RegExp(`\\b${escapeRegex(name)}\\b`, 'i').test(msg.content)) ||
      matchBossByLastWord(msg.content, bosses)?.name;
    if (!bossName) {
      results.push({ messageId: msg.id, skipped: true, reason: 'no known boss name found in message' });
      continue;
    }

    const localPosted = new Date(new Date(msg.timestamp).getTime() + BOSS_CHAT_TIMEZONE_OFFSET_MINUTES * 60000);
    const fallbackDate = localPosted.toISOString().slice(0, 10);
    const dateMatch = extractDateFromText(msg.content, year ?? localPosted.getUTCFullYear());
    const date = dateMatch ? dateMatch.date : fallbackDate;

    const tokens = extractNameTokens(msg.content, bossName);
    const matchedIds = new Set();
    const matchedNames = [];
    const unmatched = [];
    for (const token of tokens) {
      const match = matchMemberForToken(token, members);
      if (match) {
        matchedIds.add(match.member.id);
        matchedNames.push(match.member.name);
      } else {
        unmatched.push(token);
      }
    }
    if (!matchedIds.size) {
      // Surfaces exactly what was extracted from the message (even though
      // none of it matched) -- "no attendee names recognized" alone doesn't
      // say whether nothing was found at all or everything found came back
      // unmatched, which look identical without this.
      results.push({ messageId: msg.id, skipped: true, reason: 'no attendee names recognized', boss: bossName, date, attempted: tokens });
      continue;
    }

    // Some bosses spawn more than once in a single day, and guessing which
    // existing session a message "really" belongs to (by date+boss, by a
    // time window, even by an exact time match) kept getting it wrong --
    // respawns can land closer together than any reasonable window, and two
    // different people confirming what's actually the same kill would
    // otherwise need yet another heuristic. So: every message that isn't a
    // re-processed edit of one we've already seen creates its own brand
    // new session, full stop -- no merging across different messages at
    // all. An edit to a message we've already logged updates THAT SAME
    // session (tracked explicitly below, not re-found by matching), since
    // that's unambiguous: it's still the one message being corrected.
    //
    // A brand-new message is claimed only now, once it's known to name a
    // boss and attendees -- claiming every new message up front (and
    // un-claiming the ones with nothing typed) briefly marked screenshot
    // posts as logged, and a screenshot review's Save landing in that
    // moment was refused as "already logged" with nothing saved. The
    // claim is still atomic: a conflict means another run, or that Save,
    // got this message first.
    if (!logged) {
      const { rows: claimRows } = await sql`
        INSERT INTO cave_attendance_logged_messages (message_id, edited_at, session_id)
        VALUES (${msg.id}, ${msg.edited_timestamp || null}, NULL)
        ON CONFLICT (message_id) DO NOTHING
        RETURNING message_id
      `;
      if (!claimRows.length) {
        results.push({ messageId: msg.id, skipped: true, reason: 'already logged' });
        continue;
      }
    }
    const killedAt = explicit ? explicit.killedAt : null;
    let session;
    if (editedSinceLogged && logged.session_id) {
      const { rows: existingRows } = await sql`SELECT * FROM cave_sessions WHERE id = ${logged.session_id}`;
      const existing = existingRows[0];
      const mergedAttendees = Array.from(new Set([...(existing?.attendees || []), ...matchedIds]));
      const { rows } = await sql`
        UPDATE cave_sessions SET attendees = ${JSON.stringify(mergedAttendees)}, killed_at = COALESCE(killed_at, ${killedAt}), unrecognized = ${JSON.stringify(unmatched)} WHERE id = ${logged.session_id} RETURNING *
      `;
      session = rows[0];
    } else {
      const { rows } = await sql`
        INSERT INTO cave_sessions (id, date, run, attendees, killed_at, unrecognized)
        VALUES (${crypto.randomUUID()}, ${date}, ${bossName}, ${JSON.stringify(Array.from(matchedIds))}, ${killedAt}, ${JSON.stringify(unmatched)})
        RETURNING *
      `;
      session = rows[0];
    }

    // Recorded as soon as the attendance itself is saved — before the
    // confirmation post below — so a message is never re-applied (or
    // re-confirmed) on a later sync even if that post attempt fails. Stores
    // the message's current edited_timestamp (if any) and which session it
    // produced, so a later edit updates that exact session instead of
    // either skipping forever or being re-matched by guesswork.
    await sql`
      INSERT INTO cave_attendance_logged_messages (message_id, edited_at, session_id) VALUES (${msg.id}, ${msg.edited_timestamp || null}, ${session.id})
      ON CONFLICT (message_id) DO UPDATE SET edited_at = ${msg.edited_timestamp || null}, session_id = ${session.id}
    `;

    // A confirmation reply is only useful while it's still visible near the
    // original message in the channel — for a message this old, someone is
    // running a historical backfill (a big date-range manual sync, or a
    // first-ever poll with no prior cursor/dedup state), where posting a
    // reply for every match would flood the channel with confirmations for
    // dates everyone already moved past. The attendance itself is still
    // saved either way; only the Discord reply is conditional on recency —
    // this holds regardless of cave_attendance_logged_messages/poll-cursor
    // state, so it can't regress into a flood again if either is ever reset.
    // Uses whichever of posted/edited is more recent, so editing an old
    // message today still gets a fresh confirmation reply.
    const CONFIRMATION_MAX_AGE_MS = 48 * 60 * 60 * 1000;
    const lastActivityMs = Math.max(new Date(msg.timestamp).getTime(), msg.edited_timestamp ? new Date(msg.edited_timestamp).getTime() : 0);
    const isRecent = Date.now() - lastActivityMs <= CONFIRMATION_MAX_AGE_MS;

    let discordPosted = false;
    if (isRecent) {
      try {
        // The kill's record (same as a screenshot Save's: lib/caveOcrReview.js),
        // drawn from the database, so it stays right: an edited post, ➕/➖,
        // the website and rescans all redraw this one message instead of
        // leaving a stale "Not recognized" list behind.
        if (session.record_message_id && session.record_channel_id) {
          await redrawRecord(session.record_channel_id, session.record_message_id, session.id, '✏️ post edited');
          discordPosted = true;
        } else {
          const payload = await recordPayload(session.id, null, null, { authorId: msg.author?.id });
          // retriesLeft: 0 -- a 429 retry resends the identical request, and
          // if Discord's own response was just ambiguous under load, that
          // retry is what actually double-posts this confirmation (the
          // attendance itself is already saved above regardless of whether
          // this post lands at all, let alone twice).
          const confirmRes = await discordFetch(
            `https://discord.com/api/v10/channels/${channelId}/messages`,
            {
              method: 'POST',
              headers: { Authorization: `Bot ${botToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...payload, message_reference: { message_id: msg.id } }),
            },
            0
          );
          discordPosted = confirmRes.ok;
          if (confirmRes.ok) {
            const posted = await confirmRes.json();
            await setRecordMessage(session.id, channelId, posted.id);
          }
        }
      } catch (err) {
        console.error('cave-attendance-sync confirm post failed', err);
      }
    }

    results.push({
      messageId: msg.id,
      sessionId: session.id,
      boss: bossName,
      date,
      matchedNames,
      unmatched,
      discordPosted,
    });
  }

  return results;
}

// One-time cleanup for cave_sessions rows that got wrongly combined by the
// old date+boss(+time-window) merge logic, before every logged message got
// its own session id tracked. Re-fetches each affected message fresh from
// Discord and re-parses it with the CURRENT (un-merging) logic to recover
// exactly which attendees belonged to it alone, then splits the old shared
// session back into one session per message. Only ever touches
// cave_attendance_logged_messages rows with session_id still NULL (i.e.
// logged before that column existed) -- anything logged since the fix
// already has its own session and is left untouched, making this safe to
// run more than once. dryRun computes and returns the same plan without
// writing anything, so it can be previewed before committing.
app.post('/api/cave-attendance-unmerge', async (req, res) => {
  const dryRun = !!(req.body || {}).dryRun;
  const botToken = process.env.DISCORD_BOT_TOKEN;
  const guildId = process.env.DISCORD_GUILD_ID;
  if (!botToken || !guildId) {
    return res.status(400).json({ error: 'DISCORD_BOT_TOKEN and DISCORD_GUILD_ID must be configured' });
  }
  const { channelId, error } = await resolveCaveAttendanceChannelId(botToken, guildId);
  if (error) return res.status(error.status).json(error.body);

  await ensureSchema();

  const { rows: orphanRows } = await sql`SELECT message_id FROM cave_attendance_logged_messages WHERE session_id IS NULL`;
  if (!orphanRows.length) {
    return res.json({ dryRun, groups: [], reconstructedErrors: [], message: 'Nothing to fix — every logged message is already linked to its own session.' });
  }

  const [{ rows: bosses }, { rows: members }] = await Promise.all([
    sql`SELECT name FROM boss_timers`,
    sql`SELECT id, name, alias FROM members`,
  ]);
  const bossNames = bosses.map((b) => b.name).sort((a, b) => b.length - a.length);

  // Re-derive exactly what each orphaned message alone contributed, using
  // today's parsing/matching logic instead of trusting whatever got merged
  // into the shared session at the time.
  const reconstructed = [];
  for (const { message_id } of orphanRows) {
    const msgRes = await discordFetch(`https://discord.com/api/v10/channels/${channelId}/messages/${message_id}`, {
      headers: { Authorization: `Bot ${botToken}` },
    });
    if (!msgRes.ok) {
      reconstructed.push({ messageId: message_id, error: `could not refetch message (status ${msgRes.status})` });
      continue;
    }
    const msg = await msgRes.json();

    const explicit = parseTimeOfDeathMessage(msg.content, msg.timestamp);
    const bossName = explicit ? explicit.bossName : bossNames.find((name) => new RegExp(`\\b${escapeRegex(name)}\\b`, 'i').test(msg.content));
    if (!bossName) {
      reconstructed.push({ messageId: message_id, error: 'no known boss name found on refetch' });
      continue;
    }
    const localPosted = new Date(new Date(msg.timestamp).getTime() + BOSS_CHAT_TIMEZONE_OFFSET_MINUTES * 60000);
    const fallbackDate = localPosted.toISOString().slice(0, 10);
    const dateMatch = extractDateFromText(msg.content, localPosted.getUTCFullYear());
    const date = dateMatch ? dateMatch.date : fallbackDate;

    const tokens = extractNameTokens(msg.content, bossName);
    const attendeeIds = new Set();
    for (const token of tokens) {
      const match = matchMemberForToken(token, members);
      if (match) attendeeIds.add(match.member.id);
    }
    if (!attendeeIds.size) {
      reconstructed.push({ messageId: message_id, error: 'no attendees recognized on refetch' });
      continue;
    }
    reconstructed.push({ messageId: message_id, date, bossName, killedAt: explicit ? explicit.killedAt : null, attendeeIds: Array.from(attendeeIds) });
  }

  // Group by the OLD merge key (date + boss, case-insensitive) to find
  // which shared session each group of messages used to feed into.
  const groups = new Map();
  reconstructed.filter((r) => !r.error).forEach((r) => {
    const key = `${r.date}::${r.bossName.toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  });

  const summary = [];
  for (const [key, items] of groups) {
    const [date, bossLower] = key.split('::');
    // Earliest by created_at is almost certainly the pre-fix shared session
    // for this date+boss -- any newer session for the same date+boss would
    // have been created by the fixed one-session-per-message logic, after
    // this cleanup's cutoff, and should never be touched here.
    const { rows: existingSessionRows } = await sql`
      SELECT * FROM cave_sessions WHERE date = ${date} AND LOWER(run) = ${bossLower} ORDER BY created_at ASC LIMIT 1
    `;
    const oldSession = existingSessionRows[0];
    if (!oldSession) continue;

    if (items.length <= 1) {
      // Nothing was actually merged here -- just backfill session_id so
      // this message is tracked correctly for future edits.
      if (!dryRun) {
        await sql`UPDATE cave_attendance_logged_messages SET session_id = ${oldSession.id} WHERE message_id = ${items[0].messageId}`;
      }
      continue;
    }

    // Earliest kill first, so loot ends up on whichever kill happened first.
    items.sort((a, b) => {
      if (a.killedAt && b.killedAt) return new Date(a.killedAt).getTime() - new Date(b.killedAt).getTime();
      if (a.killedAt) return -1;
      if (b.killedAt) return 1;
      return 0;
    });

    const plan = {
      date,
      boss: oldSession.run,
      oldSessionId: oldSession.id,
      splitInto: items.map((item) => ({ killedAt: item.killedAt, attendeeCount: item.attendeeIds.length })),
    };

    if (!dryRun) {
      const newSessionIds = [];
      for (const item of items) {
        const newId = crypto.randomUUID();
        await sql`
          INSERT INTO cave_sessions (id, date, run, attendees, killed_at)
          VALUES (${newId}, ${item.date}, ${oldSession.run}, ${JSON.stringify(item.attendeeIds)}, ${item.killedAt})
        `;
        await sql`UPDATE cave_attendance_logged_messages SET session_id = ${newId} WHERE message_id = ${item.messageId}`;
        newSessionIds.push(newId);
      }
      // Move the old session's loot onto the earliest new session, then
      // delete the now-redundant merged one.
      await sql`UPDATE cave_records SET session_id = ${newSessionIds[0]} WHERE session_id = ${oldSession.id}`;
      await sql`DELETE FROM cave_sessions WHERE id = ${oldSession.id}`;
      plan.newSessionIds = newSessionIds;
    }

    summary.push(plan);
  }

  if (!dryRun && summary.length) {
    await logActivity(req, {
      action: 'update',
      entityType: 'cave_attendance_unmerge',
      entityId: null,
      description: `Un-merged ${summary.length} previously-combined cave attendance record(s) back into their original separate kills`,
    });
  }

  res.json({ dryRun, groups: summary, reconstructedErrors: reconstructed.filter((r) => r.error) });
});

// Scans #cave-attendance for a given month — manual, admin-triggered version
// (see /api/discord/poll-cave-attendance below for the automatic one).
app.post('/api/cave-attendance-sync', async (req, res) => {
  const { month } = req.body || {};
  if (!/^\d{4}-\d{2}$/.test(month || '')) return res.status(400).json({ error: 'month must be in YYYY-MM format' });

  const botToken = process.env.DISCORD_BOT_TOKEN;
  const guildId = process.env.DISCORD_GUILD_ID;
  if (!botToken || !guildId) {
    return res.status(400).json({ error: 'DISCORD_BOT_TOKEN and DISCORD_GUILD_ID must be configured' });
  }

  const { channelId, error } = await resolveCaveAttendanceChannelId(botToken, guildId);
  if (error) return res.status(error.status).json(error.body);

  const [year, monthNum] = month.split('-').map(Number);
  const startMs = Date.UTC(year, monthNum - 1, 1) - BOSS_CHAT_TIMEZONE_OFFSET_MINUTES * 60000;
  const endMs = Date.UTC(year, monthNum, 1) - BOSS_CHAT_TIMEZONE_OFFSET_MINUTES * 60000;

  const messages = [];
  let before = snowflakeForTimestamp(endMs);
  for (let page = 0; page < 20; page++) {
    const url = new URL(`https://discord.com/api/v10/channels/${channelId}/messages`);
    url.searchParams.set('limit', '100');
    url.searchParams.set('before', before);
    const msgRes = await discordFetch(url, { headers: { Authorization: `Bot ${botToken}` } });
    if (!msgRes.ok) return res.status(502).json({ error: 'failed to fetch messages', details: await msgRes.text() });
    const batch = await msgRes.json();
    if (!batch.length) break;
    // A brief pause between pages — the messages endpoint's rate limit is
    // tight enough that scanning a busy month back-to-back can trip it even
    // with discordFetch's retry as a backstop.
    if (page > 0) await new Promise((resolve) => setTimeout(resolve, 300));

    let hitOlder = false;
    for (const msg of batch) {
      const t = new Date(msg.timestamp).getTime();
      if (t < startMs) { hitOlder = true; continue; }
      if (t < endMs && !msg.author?.bot) messages.push(msg);
    }
    before = batch[batch.length - 1].id;
    if (hitOlder || batch.length < 100) break;
  }

  const results = await processCaveAttendanceMessages(messages, { channelId, botToken, year });
  const applied = results.filter((r) => !r.skipped);
  await logActivity(req, {
    action: 'update',
    entityType: 'cave_attendance_sync',
    entityId: null,
    description: `Synced attendance from Discord for ${month} — scanned ${messages.length} message(s), logged ${applied.length}`,
  });
  res.json({ channelId, scanned: messages.length, results });
});

// Automatic version of the sync above — polls for whatever's new since the
// last run (cursor in cave_attendance_poll_state, same pattern as
// poll-boss-kills) instead of requiring someone to click "Sync from
// Discord". Outside the cookie-auth gate so Vercel Cron or an external
// scheduler can call it directly, protected by its own CRON_SECRET bearer
// check instead — see vercel.json for the schedule.
// Once per start: the "✅ Logged Successfully" replies posted before records
// were redrawn from the database (plain text, frozen at posting time -- e.g.
// still listing names a rescan or ➕ added since) become the live record
// format, and every recent record is remembered on its kill so later changes
// redraw it. Only the channel's last 100 messages, last 7 days.
let legacyCaveRecordsUpgraded = false;
let commandsRegisteredThisStart = false;
async function upgradeLegacyCaveRecords(channelId, botToken) {
  const res = await discordFetch(`https://discord.com/api/v10/channels/${channelId}/messages?limit=100`, { headers: { Authorization: `Bot ${botToken}` } });
  if (!res.ok) throw new Error(`discord fetch failed: ${res.status}`);
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const { rows: allMembers } = await sql`SELECT id, name, alias FROM members`;
  let upgraded = 0;
  for (const m of await res.json()) {
    if (!m.author?.bot || new Date(m.timestamp).getTime() < weekAgo) continue;
    const addButton = (m.components || []).flatMap((r) => r.components || []).find((c) => String(c.custom_id || '').startsWith('caveocr:rec:add:'));
    if (!addButton) continue;
    const sessionId = addButton.custom_id.slice('caveocr:rec:add:'.length).split(':')[0];
    const { rows } = await sql`SELECT id, run, record_message_id FROM cave_sessions WHERE id = ${sessionId}`;
    const session = rows[0];
    if (!session) continue;
    if (!session.record_message_id) await setRecordMessage(session.id, channelId, m.id);
    if (!(m.content || '').startsWith('✅ Logged Successfully')) continue; // already the live format
    // Names typed in the original post that still match nobody.
    const typed = m.referenced_message?.content || '';
    const unknown = extractNameTokens(typed, session.run).filter((t) => !matchMemberForToken(t, allMembers));
    await sql`UPDATE cave_sessions SET unrecognized = ${JSON.stringify(unknown)} WHERE id = ${session.id}`;
    const payload = await recordPayload(session.id, m);
    const patch = await discordFetch(`https://discord.com/api/v10/channels/${channelId}/messages/${m.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bot ${botToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (patch.ok) upgraded++;
  }
  if (upgraded) console.log(`cave records: ${upgraded} old reply(s) redrawn from the database`);
}

app.all('/api/discord/poll-cave-attendance', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const botToken = process.env.DISCORD_BOT_TOKEN;
  const guildId = process.env.DISCORD_GUILD_ID;
  if (!botToken || !guildId) {
    return res.json({ skipped: true, reason: 'DISCORD_BOT_TOKEN or DISCORD_GUILD_ID not configured' });
  }

  try {
    await ensureSchema();

    const { channelId, error } = await resolveCaveAttendanceChannelId(botToken, guildId);
    if (error) return res.status(error.status).json(error.body);

    const { rows: stateRows } = await sql`SELECT last_message_id FROM cave_attendance_poll_state WHERE id = 1`;
    const lastId = stateRows[0]?.last_message_id;

    const url = new URL(`https://discord.com/api/v10/channels/${channelId}/messages`);
    url.searchParams.set('limit', '100');
    if (lastId) url.searchParams.set('after', lastId);

    const discordRes = await discordFetch(url, { headers: { Authorization: `Bot ${botToken}` } });
    if (!discordRes.ok) {
      return res.status(502).json({ error: 'discord fetch failed', details: await discordRes.text() });
    }
    // Newest-first regardless of the after param — advance the cursor off
    // the raw (unfiltered) newest id so a quiet channel doesn't get
    // re-fetched forever, then process oldest-first so an earlier date's
    // attendance is never overshadowed by a same-poll later message.
    const rawMessages = await discordRes.json();
    const newestRawId = rawMessages[0]?.id;
    const messages = rawMessages.filter((msg) => !msg.author?.bot).reverse();

    const results = await processCaveAttendanceMessages(messages, { channelId, botToken });
    // Records changed on another PC (or from the database) since: redrawn here.
    redrawStaleRecords().catch((err) => console.error('stale cave records:', err.message));
    if (!legacyCaveRecordsUpgraded) {
      legacyCaveRecordsUpgraded = true;
      upgradeLegacyCaveRecords(channelId, botToken).catch((err) => console.error('cave records upgrade failed:', err.message));
    }
    // Once per start, on the host (only the host's bot calls this): the
    // slash commands as this version defines them, so a changed /growth
    // reaches Discord with the auto-update, no one running a script.
    if (!commandsRegisteredThisStart) {
      commandsRegisteredThisStart = true;
      // The outcome goes in the activity log: the host's console isn't
      // visible from other PCs.
      const logRegistration = (description) => sql`
        INSERT INTO activity_log (id, user_id, username, role, action, entity_type, entity_id, description)
        VALUES (${crypto.randomUUID()}, NULL, 'System', 'system', 'update', 'discord_commands', NULL, ${description})
      `.catch(() => {});
      registerCommands()
        .then((cmds) => logRegistration(`Discord commands registered (version ${APP_VERSION.commit || ''}): ${cmds.map((c) => `/${c.name} [${(c.options || []).map((o) => o.name).join(', ')}]`).join(' ')}`))
        .catch((err) => {
          console.error('discord command registration failed:', err.message);
          logRegistration(`Discord command registration failed: ${err.message}`);
        });
    }

    if (newestRawId) {
      await sql`
        INSERT INTO cave_attendance_poll_state (id, last_message_id, updated_at) VALUES (1, ${newestRawId}, now())
        ON CONFLICT (id) DO UPDATE SET last_message_id = ${newestRawId}, updated_at = now()
      `;
    }

    res.json({ scanned: messages.length, results });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'database unavailable' });
  }
});

// Finds the bot's own "Logged Successfully" replies in #cave-attendance,
// grouped by which original message each one is replying to. A group with
// more than one reply means a historical backfill re-confirmed a message
// that was already answered — the fix above (48-hour recency gate) stops
// this from happening again, but doesn't touch replies already posted, so
// this is a one-off way to find (and, via the cleanup route below, remove)
// the leftover duplicates. Keeps the oldest reply in each group and reports
// the rest — never deletes anything itself.
async function findDuplicateCaveConfirmations(botToken, channelId) {
  const messages = [];
  let before;
  for (let page = 0; page < 20; page++) {
    const url = new URL(`https://discord.com/api/v10/channels/${channelId}/messages`);
    url.searchParams.set('limit', '100');
    if (before) url.searchParams.set('before', before);
    const discordRes = await discordFetch(url, { headers: { Authorization: `Bot ${botToken}` } });
    if (!discordRes.ok) throw new Error(`discord fetch failed: ${await discordRes.text()}`);
    const batch = await discordRes.json();
    if (!batch.length) break;
    messages.push(...batch);
    before = batch[batch.length - 1].id;
    if (batch.length < 100) break;
    // A brief pause between pages — the messages endpoint's rate limit is
    // tight enough that a 20-page scan back-to-back can trip it even with
    // discordFetch's retry as a backstop.
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  const confirmations = messages.filter(
    (m) =>
      m.author?.bot &&
      typeof m.content === 'string' &&
      m.content.startsWith('✅ Logged Successfully') &&
      m.message_reference?.message_id
  );

  const byOriginal = new Map();
  for (const m of confirmations) {
    const key = m.message_reference.message_id;
    if (!byOriginal.has(key)) byOriginal.set(key, []);
    byOriginal.get(key).push(m);
  }

  const duplicateGroups = [];
  for (const [originalMessageId, group] of byOriginal) {
    if (group.length < 2) continue;
    group.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    const [keep, ...duplicates] = group;
    duplicateGroups.push({
      originalMessageId,
      keptMessageId: keep.id,
      duplicateMessageIds: duplicates.map((d) => d.id),
      preview: keep.content.split('\n')[0],
    });
  }
  return duplicateGroups;
}

app.get('/api/discord/cave-attendance-duplicates', async (req, res) => {
  const botToken = process.env.DISCORD_BOT_TOKEN;
  const guildId = process.env.DISCORD_GUILD_ID;
  if (!botToken || !guildId) {
    return res.status(400).json({ error: 'DISCORD_BOT_TOKEN and DISCORD_GUILD_ID must be configured' });
  }
  const { channelId, error } = await resolveCaveAttendanceChannelId(botToken, guildId);
  if (error) return res.status(error.status).json(error.body);

  try {
    const duplicateGroups = await findDuplicateCaveConfirmations(botToken, channelId);
    const totalDuplicates = duplicateGroups.reduce((sum, g) => sum + g.duplicateMessageIds.length, 0);
    res.json({ duplicateGroups, totalDuplicates });
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/discord/cave-attendance-duplicates/cleanup', async (req, res) => {
  const botToken = process.env.DISCORD_BOT_TOKEN;
  const guildId = process.env.DISCORD_GUILD_ID;
  if (!botToken || !guildId) {
    return res.status(400).json({ error: 'DISCORD_BOT_TOKEN and DISCORD_GUILD_ID must be configured' });
  }
  const { channelId, error } = await resolveCaveAttendanceChannelId(botToken, guildId);
  if (error) return res.status(error.status).json(error.body);

  try {
    const duplicateGroups = await findDuplicateCaveConfirmations(botToken, channelId);
    let deleted = 0;
    const failed = [];
    for (const group of duplicateGroups) {
      for (const id of group.duplicateMessageIds) {
        const delRes = await discordFetch(`https://discord.com/api/v10/channels/${channelId}/messages/${id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bot ${botToken}` },
        });
        if (delRes.ok) {
          deleted++;
        } else {
          failed.push({ messageId: id, status: delRes.status, details: await delRes.text() });
        }
        // Individual message deletes are rate-limited fairly tightly —
        // a short pause between calls keeps a big cleanup from tripping it.
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
    await logActivity(req, {
      action: 'delete',
      entityType: 'cave_attendance_duplicate_confirmation',
      description: `Cleaned up ${deleted} duplicate Discord confirmation(s) in #cave-attendance${failed.length ? ` — ${failed.length} failed` : ''}`,
    });
    res.json({ deleted, failed });
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: err.message });
  }
});

module.exports = app;
