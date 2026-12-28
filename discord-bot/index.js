// Capital Records cave attendance bot -- runs on a PC, not on Vercel.
//
// Watches #cave-attendance over Discord's gateway (only a live connection
// hears new messages). A post with screenshots + a boss name and no typed
// name list is read right here with local OCR (../lib/attendanceOcr.js,
// tesseract.js) and answered with a Review; Save / Cancel / ➕ on that
// Review are answered by the website, so they work even when this PC is off.
// Typed-list posts are left to the website's own sync, as before.
//
// Only screenshots posted while it's running are read: posts made before
// it started (or while it was off) are left alone, unless
// CAVE_OCR_CATCH_UP_DAYS is set to look back that many days on start.
//
// Only ONE copy may run at a time (two would both answer every post): with
// several host PCs, lib/hostLease.js picks one and the rest stand by.
const path = require('path');
const dotenv = require('dotenv');
// This folder's .env first, then the app's own .env.local / .env (none
// override a value already set).
dotenv.config({ path: path.join(__dirname, '.env') });
dotenv.config({ path: path.join(__dirname, '..', '.env.local') });
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const { Client, GatewayIntentBits, Partials, ActivityType, ChannelType } = require('discord.js');

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const GUILD_ID = process.env.DISCORD_GUILD_ID;
const CATCH_UP_DAYS = Number(process.env.CAVE_OCR_CATCH_UP_DAYS || 0);
// The #cave-attendance channel; DISCORD_CAVE_ATTENDANCE_CHANNEL_ID overrides it.
const DEFAULT_CHANNEL_ID = '1494021948915585272';

const missing = ['DISCORD_BOT_TOKEN', 'DATABASE_URL'].filter((k) => !process.env[k] && !(k === 'DATABASE_URL' && process.env.POSTGRES_URL));
if (missing.length) {
  console.error(`Missing ${missing.join(' and ')} -- put them in discord-bot/.env or the app's .env.local (see discord-bot/README.md).`);
  process.exit(1);
}

const { reviewScreenshotPost, loadContext, findBoss, openReviews, BOT_VERSION } = require('../lib/caveOcrScan');
// "v1.1.0 d2334bf": the code this bot runs, on its Discord status -- after a
// push, the status shows when the bot PC has updated (it restarts on update).
const VERSION = (BOT_VERSION || '').replace(/^bot /, '');
const { scanBossListPost } = require('../lib/bossListScan');

// A screenshot of the game's boss list ("Hotura · 31 m left") sets the boss
// timers (lib/bossListScan.js). It's tried first for posts the attendance
// reader would refuse anyway (no boss name in the text), or that say they're
// about timers; a screenshot that isn't the list goes on to attendance.
const BOSS_LIST_WORDS = /\b(timers?|spawns?|spawning|respawn|left)\b/i;
const mayBeBossList = (rest, ctx) => !findBoss(rest.content, ctx.bosses) || BOSS_LIST_WORDS.test(rest.content);

// MessageContent is privileged: turn on "Message Content Intent" under
// Bot in the Discord Developer Portal, or the bot sees empty posts.
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  partials: [Partials.Message, Partials.Channel],
});

let channelIds = (process.env.DISCORD_CAVE_ATTENDANCE_CHANNEL_ID || DEFAULT_CHANNEL_ID).split(',').map((s) => s.trim()).filter(Boolean);

// discord.js Message -> the REST shape lib/caveOcrScan.js works with.
function toRest(m) {
  return {
    id: m.id,
    channel_id: m.channelId,
    content: m.content || '',
    timestamp: new Date(m.createdTimestamp).toISOString(),
    author: { id: m.author?.id, username: m.author?.username, global_name: m.author?.globalName, bot: m.author?.bot },
    member: m.member ? { nick: m.member.nickname } : null,
    attachments: [...m.attachments.values()].map((a) => ({ url: a.url, filename: a.name, content_type: a.contentType })),
    reactions: [...m.reactions.cache.values()].map((r) => ({ me: r.me, emoji: { name: r.emoji.name } })),
  };
}

// One post at a time: OCR is CPU-heavy, and the order matches the channel.
let queue = Promise.resolve();
const queued = new Set();
function enqueue(message) {
  if (queued.has(message.id)) return;
  queued.add(message.id);
  queue = queue
    .then(async () => {
      const ctx = await loadContext();
      const rest = toRest(message);
      if (mayBeBossList(rest, ctx)) {
        setStatus('reading the boss list');
        const list = await scanBossListPost(rest)
          .catch((err) => (console.error(`boss list check of ${message.id} failed:`, err.message), { handled: false }))
          .finally(() => setStatus(null));
        if (list.handled) {
          console.log(`[${new Date().toLocaleString()}] ${message.id}: ${list.result}`);
          return;
        }
      }
      const result = await reviewScreenshotPost(rest, { ctx, onStatus: setStatus });
      if (!result.startsWith('skipped')) console.log(`[${new Date().toLocaleString()}] ${message.id}: ${result}`);
    })
    .catch((err) => console.error(`post ${message.id} failed:`, err))
    .finally(() => queued.delete(message.id));
}

// On start: Reviews still waiting for Save (last 24 hours) are read again
// with this version's reader and updated in place, so a reader fix reaches
// them without anyone reposting. In the same queue as new posts.
async function refreshOpenReviews() {
  for (const id of channelIds) {
    const open = await openReviews(id).catch((err) => (console.error('open Reviews not checked:', err.message), []));
    if (open.length) console.log(`Reading ${open.length} unsaved Review(s) again with the updated reader.`);
    for (const { review, post } of open) {
      queue = queue
        .then(async () => {
          const ctx = await loadContext();
          const result = await reviewScreenshotPost(post, { ctx, onStatus: setStatus, replace: review });
          console.log(`[${new Date().toLocaleString()}] ${post.id}: ${result}`);
        })
        .catch((err) => console.error(`Review ${review.id} not refreshed:`, err.message));
    }
  }
}

// The website's public address (scripts/tunnel.js writes it here on the host
// PC: https://nc-capital.pages.dev once that's set up, else the tunnel's
// own link); shown as the bot's Discord status whenever it isn't reading.
const PUBLIC_URL_FILE = require('path').join(__dirname, '..', 'logs', 'public-address.txt');
function publicUrl() {
  try {
    return require('fs').readFileSync(PUBLIC_URL_FILE, 'utf8').trim();
  } catch {
    return '';
  }
}
let reading = false;
function setStatus(text) {
  reading = Boolean(text);
  try {
    const link = publicUrl();
    const v = VERSION ? ` · ${VERSION}` : '';
    if (text) client.user?.setActivity(text.slice(0, 120), { type: ActivityType.Playing });
    else if (link) client.user?.setActivity(`🌐 ${link.replace(/^https:\/\//, '')}${v}`, { type: ActivityType.Custom, state: `🌐 Website: ${link}${v}` });
    else client.user?.setActivity(`cave attendance screenshots${v}`, { type: ActivityType.Watching });
    if (text) console.log(`  … ${text}`);
  } catch { /* status only */ }
}
// A new link (the tunnel restarted) shows up within a minute.
let shownUrl = '';
setInterval(() => {
  const link = publicUrl();
  if (link !== shownUrl && !reading) {
    shownUrl = link;
    setStatus(null);
  }
}, 30 * 1000);

async function resolveChannels() {
  if (channelIds.length) return;
  if (!GUILD_ID) throw new Error('Set DISCORD_CAVE_ATTENDANCE_CHANNEL_ID (or DISCORD_GUILD_ID to find #cave-attendance by name).');
  const guild = await client.guilds.fetch(GUILD_ID);
  const channels = await guild.channels.fetch();
  const found = channels.find((c) => c && c.type === ChannelType.GuildText && c.name.toLowerCase() === 'cave-attendance');
  if (!found) throw new Error('No #cave-attendance channel found -- set DISCORD_CAVE_ATTENDANCE_CHANNEL_ID.');
  channelIds = [found.id];
}

async function catchUp() {
  if (!(CATCH_UP_DAYS > 0)) {
    console.log('Reading only screenshots posted from now on (no catch-up).');
    return;
  }
  const since = Date.now() - CATCH_UP_DAYS * 24 * 60 * 60 * 1000;
  for (const id of channelIds) {
    const channel = await client.channels.fetch(id);
    const recent = [];
    let before;
    for (let page = 0; page < 5; page++) {
      const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      if (!batch.size) break;
      for (const m of batch.values()) if (m.createdTimestamp >= since) recent.push(m);
      before = batch.last().id;
      if (batch.last().createdTimestamp < since || batch.size < 100) break;
    }
    const todo = recent.filter((m) => !m.author.bot && m.attachments.size).sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    console.log(`Catch-up: ${todo.length} recent post(s) with attachments in #${channel.name} to check.`);
    todo.forEach(enqueue);
  }
}

client.once('clientReady', async () => {
  try {
    // The database setup (lib/db.js ensureSchema) is ~100 queries the first
    // time a process touches the database -- run it now, not inside the
    // first button press, which must be answered within 3 seconds.
    const started = Date.now();
    await require('../lib/db').ensureSchema();
    console.log(`Database ready (${((Date.now() - started) / 1000).toFixed(1)}s).`);
    await resolveChannels();
    console.log(`Logged in as ${client.user.tag} (${VERSION || 'version unknown'}) -- watching channel(s) ${channelIds.join(', ')}`);
    setStatus(null);
    startJobs();
    // The item icons loot rows are named by (lib/itemIcons.js): ~1 minute
    // to prepare the first time on a PC, so done now, not in a Review.
    require('../lib/itemIcons').library()
      .then((items) => console.log(`Item icons ready (${items.length}).`))
      .catch((err) => console.error('item icons: not ready:', err.message));
    queueGrowthHowTo(0); // on start too: entries made while it was off
    await catchUp();
    await refreshOpenReviews();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
});

// #🏆growth-rate: the how-to for /growth stays the channel's last message.
// After every new message there (a /growth entry, a question...), the bot's
// previous how-to is deleted and posted again at the bottom -- a few
// seconds later, so a burst of entries moves it once.
const GROWTH_CHANNEL_ID = process.env.DISCORD_GROWTH_CHANNEL_ID || '1494021948412264659';
const GROWTH_HOWTO_TITLE = '📈 How to send your Growth Rate';
const GROWTH_SAMPLE = path.join(__dirname, '..', 'public', 'discord-assets', 'growth-sample.webp');
const isGrowthHowTo = (m) => m.author?.id === client.user?.id && m.embeds?.[0]?.title === GROWTH_HOWTO_TITLE;
let growthHowToId = null;
let growthTimer = null;
let growthMoving = Promise.resolve();
// English, Traditional Chinese, Japanese.
const GROWTH_HOWTO_TEXT = [
  '**🇬🇧 English**',
  '1. Type **`/growth`** in this channel and pick the **Capital Records** command.',
  '2. **value**: your Growth Rate number, digits only (e.g. `612345`).',
  '3. **ign**: your in-game name -- start typing and pick it from the list.',
  '4. **screenshot**: attach a screenshot that shows your Growth Rate (like the example below).',
  '5. **class**: only the first time, or if your class changed.',
  '6. Press **Enter**: your entry is posted here and saved on the website.',
  '',
  '**🇹🇼 中文**',
  '1. 在本頻道輸入 **`/growth`**，並選擇 **Capital Records** 的指令。',
  '2. **value**：你的成長率數字，只填數字（例如 `612345`）。',
  '3. **ign**：你的遊戲名稱，輸入幾個字後從清單中選擇。',
  '4. **screenshot**：附上顯示你成長率的截圖（如下方範例）。',
  '5. **class**：只在第一次或更換職業時填寫。',
  '6. 按 **Enter**：你的紀錄會發佈在這裡，並儲存到網站。',
  '',
  '**🇯🇵 日本語**',
  '1. このチャンネルで **`/growth`** と入力し、**Capital Records** のコマンドを選びます。',
  '2. **value**：成長率の数字（数字のみ。例：`612345`）。',
  '3. **ign**：ゲーム内の名前。入力し始めて、リストから選びます。',
  '4. **screenshot**：成長率が写っているスクリーンショットを添付します（下の例を参照）。',
  '5. **class**：初回、または職業を変えたときだけ入力します。',
  '6. **Enter** を押すと、ここに投稿され、ウェブサイトに保存されます。',
].join('\n');
async function moveGrowthHowTo() {
  const channel = await client.channels.fetch(GROWTH_CHANNEL_ID);
  const recent = await channel.messages.fetch({ limit: 30 });
  const last = recent.first();
  // Already last, with the current text: nothing to do. (Old text: posted again.)
  if (last && isGrowthHowTo(last) && last.embeds[0].description === GROWTH_HOWTO_TEXT) { growthHowToId = last.id; return; }
  const old = new Set(recent.filter(isGrowthHowTo).map((m) => m.id));
  if (growthHowToId) old.add(growthHowToId);
  const sent = await channel.send({
    embeds: [{
      title: GROWTH_HOWTO_TITLE,
      color: 0xf2a93c,
      description: GROWTH_HOWTO_TEXT,
      image: { url: 'attachment://growth-sample.webp' },
    }],
    files: [{ attachment: GROWTH_SAMPLE, name: 'growth-sample.webp' }],
  });
  growthHowToId = sent.id;
  for (const id of old) await channel.messages.delete(id).catch(() => {}); // already gone is fine
}
function queueGrowthHowTo(delayMs = 5000) {
  clearTimeout(growthTimer);
  growthTimer = setTimeout(() => {
    growthMoving = growthMoving.then(moveGrowthHowTo).catch((err) => console.error('growth how-to failed:', err.message));
  }, delayMs);
}

client.on('messageCreate', (message) => {
  if (message.channelId === GROWTH_CHANNEL_ID) {
    if (!isGrowthHowTo(message)) queueGrowthHowTo();
    return;
  }
  if (!channelIds.includes(message.channelId) || message.author?.bot) return;
  if (!message.attachments.size) return;
  enqueue(message);
});

// Buttons and commands (Review Save / Cancel / ➕, /growth, the boss-kill
// Confirm button), answered here with the website's own handler
// (lib/discord.js). Discord sends interactions over this gateway connection
// only while the app has NO "Interactions Endpoint URL" in the Developer
// Portal; with one set, they go to the website instead and this never runs.
const { handleInteraction } = require('../lib/discord');
client.on('raw', async (packet) => {
  if (packet.t !== 'INTERACTION_CREATE') return;
  const interaction = packet.d;
  let response;
  try {
    response = await handleInteraction(interaction);
  } catch (err) {
    console.error('interaction failed:', err);
    response = { type: 4, data: { content: 'Something went wrong handling that -- please try again.', flags: 64 } };
  }
  try {
    const res = await fetch(`https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(response),
    });
    if (!res.ok) console.error(`interaction reply refused (${res.status}): ${await res.text()}`);
    else console.log(`[${new Date().toLocaleString()}] answered ${interaction.data?.custom_id || interaction.data?.name || `interaction type ${interaction.type}`}`);
  } catch (err) {
    console.error('interaction reply failed:', err);
  }
});

// Scheduled jobs (what Vercel Cron / GitHub Actions used to trigger on the
// hosted site), run here because this bot is the one process that runs on
// exactly one PC -- the website runs on every PC, so jobs there would post
// to Discord several times. They're the website's own endpoints, called on
// this PC's local website (start-all / install.bat run both).
//   poll-cave-attendance: typed attendance lists in #cave-attendance
//   poll-boss-kills:      kills posted in Discord -> restart boss timers
//   notify-spawns:        "boss spawning soon" @everyone pings in the boss
//                         channel -- on unless NOTIFY_SPAWNS=off
const SITE_URL = (process.env.LOCAL_SITE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/+$/, '');
const SPAWN_PATH = '/api/discord/notify-spawns';
const JOBS = [
  { path: '/api/discord/poll-cave-attendance', everyMs: 60 * 1000 },
  { path: '/api/discord/poll-boss-kills', everyMs: 60 * 1000 },
  ...(process.env.NOTIFY_SPAWNS !== 'off' ? [{ path: SPAWN_PATH, everyMs: 60 * 1000 }] : []),
];
// Spawn pings at the exact moment: notify-spawns says when its next ping is
// due (nextPingAt), and this calls it again right then -- the every-minute
// check alone could be up to a minute late. The endpoint claims each ping
// before posting, so this call and the minute check never both post it.
let exactPingTimer = null;
let exactPingAt = null;
function scheduleExactPing(nextPingAt) {
  const at = nextPingAt ? new Date(nextPingAt).getTime() : NaN;
  if (!Number.isFinite(at) || at === exactPingAt) return;
  clearTimeout(exactPingTimer);
  exactPingAt = at;
  // setTimeout can't wait longer than ~24.8 days; the minute check
  // reschedules long before then anyway.
  const wait = Math.min(Math.max(at - Date.now(), 0) + 50, 24 * 60 * 60 * 1000);
  exactPingTimer = setTimeout(async () => {
    exactPingAt = null;
    try {
      const res = await fetch(`${SITE_URL}${SPAWN_PATH}`, {
        method: 'POST',
        headers: process.env.CRON_SECRET ? { Authorization: `Bearer ${process.env.CRON_SECRET}` } : {},
        signal: AbortSignal.timeout(60 * 1000),
      });
      const body = await res.json().catch(() => ({}));
      if (body.notified?.length) console.log(`[${new Date().toLocaleString()}] spawn ping: ${body.notified.join(', ')}`);
      scheduleExactPing(body.nextPingAt);
    } catch (err) {
      console.error(`[${new Date().toLocaleString()}] spawn ping failed: ${err.message} -- the minute check retries`);
    }
  }, wait);
}

function startJobs() {
  for (const job of JOBS) {
    let running = false;
    let lastError = '';
    const run = async () => {
      if (running) return; // previous run still going
      running = true;
      try {
        const res = await fetch(`${SITE_URL}${job.path}`, {
          method: 'POST',
          headers: process.env.CRON_SECRET ? { Authorization: `Bearer ${process.env.CRON_SECRET}` } : {},
          signal: AbortSignal.timeout(120 * 1000),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(`HTTP ${res.status} ${body.error || ''}`.trim());
        if (body.skipped) throw new Error(`skipped: ${body.reason}`);
        if (job.path === SPAWN_PATH) scheduleExactPing(body.nextPingAt);
        const logged = (body.results || []).filter((r) => !r.skipped);
        if (logged.length || body.matchedBosses?.length || body.notified?.length) {
          console.log(`[${new Date().toLocaleString()}] ${job.path}: ${JSON.stringify(logged.length ? logged.map((r) => `${r.boss} ${r.date} (${(r.matchedNames || []).length} names)`) : body.matchedBosses || body.notified)}`);
        }
        if (lastError) console.log(`[${new Date().toLocaleString()}] ${job.path}: working again`);
        lastError = '';
      } catch (err) {
        // Say it once, not every minute (e.g. the website isn't running).
        const msg = err.cause?.code === 'ECONNREFUSED' ? `the website (${SITE_URL}) isn't running` : err.message;
        if (msg !== lastError) console.error(`[${new Date().toLocaleString()}] ${job.path} failed: ${msg}`);
        lastError = msg;
      } finally {
        running = false;
      }
    };
    setTimeout(run, 15 * 1000); // let the website finish starting
    setInterval(run, job.everyMs);
  }
  console.log(`Scheduled jobs every minute: ${JOBS.map((j) => j.path.split('/').pop()).join(', ')} (via ${SITE_URL}).`);
}

client.on('error', (err) => console.error('Discord client error:', err));
process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));

// Only one host PC runs the bot (lib/hostLease.js): on a second one it waits
// on standby and takes over if the first goes offline. If another PC took
// over while this one was away (asleep), step down: exit, and
// start-bot.bat's loop brings it back on standby.
const { holdHostLease } = require('../lib/hostLease');
holdHostLease({
  log: (msg) => console.log(`[${new Date().toLocaleString()}] ${msg}`),
  onLost: () => {
    client.destroy();
    process.exit(0);
  },
}).then(() =>
  // A refused token used to leave the bot running but never connected (the
  // error only reached the unhandled-rejection log). Say it plainly, then exit
  // after a while so the loop retries -- e.g. once the token is replaced in
  // .env.local (run Setup again) -- without hammering Discord.
  client.login(TOKEN).catch((err) => {
    const refused = err?.code === 'TokenInvalid' || /token/i.test(err?.message || '');
    console.error(refused
      ? 'Discord refused the bot token in .env.local (it was reset or is wrong). This PC cannot run the bot until it has the current one: run Capital Records Setup again (Host PC) and paste the new token -- or choose Member PC if another PC is the host now.'
      : `Could not connect to Discord: ${err?.message || err}`);
    setTimeout(() => process.exit(1), (refused ? 10 : 1) * 60 * 1000);
  }));
