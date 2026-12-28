// Reads one #cave-attendance screenshot post and replies with its Review
// (lib/caveOcrReview.js). Runs only on the PC bot (discord-bot/): it loads
// tesseract.js and sharp through lib/attendanceOcr.js, which the website
// must never do (Vercel bills OCR as CPU time and has time limits).
//
// Which posts it takes: posts in the cave attendance channel with at least
// one image and a known boss name, and NO typed attendee list. A post with
// a typed list (screenshot attached or not) is left to the website's
// typed-list sync (lib/app.js processCaveAttendanceMessages) as before.
const { sql, ensureSchema } = require('./db');
const { moveTimerToKill } = require('./bossKillTime');
const {
  matchBossByRunName,
  matchBossByLastWord,
  BOSS_CHAT_TIMEZONE_OFFSET_MINUTES,
  parseTimeOfDeathMessage,
  escapeRegex,
  extractNameTokens,
  extractDateFromText,
  matchMemberForToken,
} = require('./caveText');
const { matchToRoster, nameKey } = require('./rosterMatch');
const { setBossNames } = require('./bosses');
const {
  MARK_READING,
  MARK_REVIEW,
  MARK_SAVED,
  MARK_FAILED,
  discordApi,
  setMark,
  redrawRecord,
  discordUpload,
  screenshotEmbeds,
  buildReviewMessage,
  reviewMeta,
} = require('./caveOcrReview');

const MAX_SCREENSHOTS = 10;

// Which code read the post ("bot v1.1.0 6bdcbe0"), shown in each Review's
// footer -- so it's easy to see whether the host PC has the latest update.
const BOT_VERSION = (() => {
  try {
    const { version } = require('../package.json');
    let commit = '';
    try {
      commit = require('child_process').execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { cwd: require('path').join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
    } catch { /* no git */ }
    return `bot v${version}${commit ? ` ${commit}` : ''}`;
  } catch {
    return null;
  }
})();
const IMAGE_FILE = /\.(png|jpe?g|webp)$/i;
const BOT_MARKS = [MARK_READING, MARK_REVIEW, MARK_SAVED, MARK_FAILED];

// Lazy: the OCR modules start Tesseract workers on first use.
let ocr = null;
function getOcr() {
  if (!ocr) ocr = { ...require('./attendanceOcr'), ...require('./lootOcr'), ...require('./lootMatch') };
  return ocr;
}

// msg: a Discord REST-shaped message ({ id, channel_id, content, timestamp,
// author, member?, attachments, reactions? }).
function imageUrlsOf(msg) {
  return (msg.attachments || [])
    .filter((a) => (a.content_type || '').startsWith('image/') || IMAGE_FILE.test(a.filename || ''))
    .map((a) => a.url)
    .slice(0, MAX_SCREENSHOTS);
}

function hasBotMark(msg) {
  return (msg.reactions || []).some((r) => r.me && BOT_MARKS.includes(r.emoji?.name));
}

function findBoss(content, bosses) {
  const explicit = parseTimeOfDeathMessage(content, new Date().toISOString());
  const byLength = [...bosses].sort((a, b) => b.name.length - a.name.length);
  return (
    (explicit && matchBossByRunName(explicit.bossName, bosses)?.name) ||
    byLength.find((b) => new RegExp(`\\b${escapeRegex(b.name)}\\b`, 'i').test(content || ''))?.name ||
    matchBossByLastWord(content, bosses)?.name ||
    null
  );
}

async function loadContext() {
  await ensureSchema();
  const [{ rows: bosses }, { rows: members }, { rows: dropped }, { rows: catalog }] = await Promise.all([
    sql`SELECT name FROM boss_timers`,
    sql`SELECT id, name, alias FROM members`,
    // Item names already on cave loot, with how often each boss dropped
    // them: completes cut-off loot-list names ("al of Advancement") and
    // breaks ties by what that boss usually drops.
    sql`SELECT r.item AS name, s.run AS boss, COUNT(*)::int AS count FROM cave_records r JOIN cave_sessions s ON s.id = r.session_id GROUP BY r.item, s.run`,
    sql`SELECT name FROM item_categories`,
  ]);
  const knownItems = [...dropped, ...catalog.map((c) => ({ name: c.name, boss: '', count: 0 }))];
  setBossNames(bosses.map((b) => b.name));
  return { bosses, members, knownItems };
}

/**
 * Should the OCR flow take this post? Cheap checks only (no OCR).
 * @returns {Promise<{ take: boolean, reason: string }>}
 */
async function classifyPost(msg, ctx) {
  if (msg.author?.bot) return { take: false, reason: 'bot message' };
  if (!imageUrlsOf(msg).length) return { take: false, reason: 'no screenshots' };
  if (hasBotMark(msg)) return { take: false, reason: 'already handled (marked)' };
  const { rows } = await sql`SELECT 1 FROM cave_attendance_logged_messages WHERE message_id = ${msg.id}`;
  if (rows.length) return { take: false, reason: 'already logged' };
  const boss = findBoss(msg.content, ctx.bosses);
  // A typed list wins: same rule the typed-list sync uses to log a post.
  const typed = extractNameTokens(msg.content, boss).filter((t) => matchMemberForToken(t, ctx.members));
  if (typed.length) return { take: false, reason: 'typed attendee list (left to the website sync)' };
  return { take: true, reason: 'screenshot post' };
}

function reply(channelId, messageId, payload) {
  return discordApi(`/channels/${channelId}/messages`, {
    method: 'POST',
    body: { ...payload, message_reference: { message_id: messageId, fail_if_not_exists: false }, allowed_mentions: { parse: [] } },
  });
}

// A progress message under the post while it's read ("⏳ Reading Hotura ·
// screenshot 2 of 4" and a bar), edited at each step and deleted once the
// Review (or an error reply) is up. Best-effort: if Discord refuses, the
// reading goes on without it.
const PROGRESS_SLOTS = 10;
function progressText(boss, label, fraction) {
  const filled = Math.max(0, Math.min(PROGRESS_SLOTS, Math.round(fraction * PROGRESS_SLOTS)));
  return `⏳ Reading **${boss}** · ${label}\n${'▰'.repeat(filled)}${'▱'.repeat(PROGRESS_SLOTS - filled)} ${Math.round(fraction * 100)}%`;
}
async function startProgress(channelId, messageId, boss, status) {
  status(`${boss}: starting`);
  const msg = await reply(channelId, messageId, { content: progressText(boss, 'starting', 0) })
    .catch((err) => (console.error('cave OCR: progress message not posted:', err.message), null));
  return {
    async step(label, fraction) {
      status(`${boss}: ${label} (${Math.round(fraction * 100)}%)`);
      if (!msg?.id) return;
      await discordApi(`/channels/${channelId}/messages/${msg.id}`, { method: 'PATCH', body: { content: progressText(boss, label, fraction) } }).catch(() => {});
    },
    async done() {
      if (!msg?.id) return;
      await discordApi(`/channels/${channelId}/messages/${msg.id}`, { method: 'DELETE' }).catch(() => {});
    },
  };
}

// Battle screenshots vs the loot list (Union Storage), as Sovereign does it:
// a screenshot with 2+ nameplates is a battle shot; one with fewer is
// checked for loot rows. A loot list can pass for a battle shot (its item
// text reads like nameplates), so if none was found, the screenshots with
// the fewest names are checked too.
const BATTLE_MIN_NAMES = 2;
const LOOT_RECHECK_SHOTS = 3;
async function splitScreenshots(buffers, onShot, boss = null) {
  const { readNamesFromScreenshot, readLootList, mergeLootScreenshots } = getOcr();
  const lootLists = [];
  const nameLists = [];
  const shotOf = new Map();
  for (const [i, buffer] of buffers.entries()) {
    await onShot(i, buffers.length);
    const names = await readNamesFromScreenshot(buffer);
    if (names.length >= BATTLE_MIN_NAMES) {
      nameLists.push(names);
      shotOf.set(names, i);
      continue;
    }
    const rows = await readLootList(buffer, { boss }).catch((err) => (console.error('cave OCR: loot list check failed:', err.message), null));
    if (rows) lootLists.push(rows);
    else nameLists.push(names);
  }
  if (!lootLists.length) {
    const byFewest = nameLists.filter((n) => shotOf.has(n)).sort((a, b) => a.length - b.length);
    for (const names of byFewest.slice(0, LOOT_RECHECK_SHOTS)) {
      const rows = await readLootList(buffers[shotOf.get(names)], { boss }).catch(() => null);
      if (rows) {
        lootLists.push(rows);
        nameLists.splice(nameLists.indexOf(names), 1);
      }
    }
  }
  return { nameLists, lootRows: mergeLootScreenshots(lootLists) };
}

// More loot rows read than the storage holds (the list's own "9/100"): some
// row is on two screenshots and was counted twice. Fewer is normal -- the
// screenshots may not show the whole storage.
function lootCountWarning(rows) {
  if (!rows.stored || rows.length <= rows.stored) return null;
  return `Read **${rows.length}** loot rows, but the storage holds **${rows.stored}**: some may be counted twice. Check the loot before saving.`;
}

// Loot rows -> one group per kill (same boss, within 30 minutes), item
// names completed against Capital's item names and totaled. Ported from
// Sovereign's buildLootGroups, without its icon library: a row with no
// readable name is named only by a same-icon row on the same list.
const LOOT_SAME_KILL_MINUTES = 30;
const NAMELESS_SAME_ICON = 10;
const NAMELESS_SAME_SHAPE = 0.62;
const NO_NAME = '(no name)';
// Each loot row's closest Night Crows item icons (lib/itemIcons.js), for
// buildLootGroups. Best-effort: without the icons the text alone decides.
async function attachIconMatches(rows) {
  const { rankByIcon } = require('./itemIcons');
  for (const row of rows) {
    if (row.iconRank || !row.tile) continue;
    row.iconRank = await rankByIcon(row.tile, { top: 5 }).catch((err) => {
      console.error('cave OCR: icon match failed:', err.message);
      return [];
    });
  }
}

// What the row's icon says, from row.iconRank: the best item, and how sure.
//  sure: clearly that item (close, and well ahead of the next one) -- it
//        can overrule the text;
//  likely: probably that item -- names a row whose text named nothing.
// Measured on a Corrupted Gatphillian list: the right item scored 0.19-0.96,
// ahead of the next by 0.05-0.44; wrong items scored 0.6+.
const ICON_SURE_SCORE = 0.75;
const ICON_SURE_LEAD = 0.12;
const ICON_LIKELY_SCORE = 1.0;
const ICON_LIKELY_LEAD = 0.04;
// Icons of another grade than the row's frame don't count: the tiers of one
// item share a picture and differ only in the frame's color -- plain Arcane
// Scroll of Prosperity (rare) was picked by its icon over the Higher one
// (epic) that the text and the epic frame both named.
function iconVerdict(row) {
  const fitsFrame = (k) => !row.grade || !ITEM_GRADES[k.name] || gradeFamily(ITEM_GRADES[k.name]) === gradeFamily(row.grade);
  const [best, next] = (row.iconRank || []).filter(fitsFrame);
  if (!best) return null;
  const lead = next ? next.score - best.score : 1;
  if (best.score <= ICON_SURE_SCORE && lead >= ICON_SURE_LEAD) return { name: best.name, sure: true };
  if (best.score <= ICON_LIKELY_SCORE && lead >= ICON_LIKELY_LEAD) return { name: best.name, sure: false };
  return null;
}

function buildLootGroups(rows, knownItems) {
  const { completeItemName, iconDistance, shapeDistance } = getOcr();
  const minutes = (wall) => Date.parse(`${wall}:00Z`) / 60000;
  const sorted = [...rows].filter((r) => r.boss && r.wall).sort((a, b) => a.wall.localeCompare(b.wall));
  const named = [];
  const results = sorted.map((row) => {
    if (!row.fragment) return null;
    const done = completeItemName(row.fragment, row.boss.boss, knownItems, new Map(), { icon: row.icon, shape: row.iconShape, lang: row.lang });
    if (done.matched && done.byText !== false) named.push({ icon: row.icon, shape: row.iconShape, name: done.name });
    return done;
  });
  const nameFromIcon = (row) => {
    if (!row.icon) return null;
    let best = null;
    for (const n of named) {
      if (!n.icon) continue;
      if (row.iconShape && n.shape && shapeDistance(row.iconShape, n.shape) > NAMELESS_SAME_SHAPE) continue;
      const d = iconDistance(row.icon, n.icon);
      if (d <= NAMELESS_SAME_ICON && (!best || d < best.d)) best = { d, name: n.name };
    }
    return best?.name || null;
  };
  const groups = [];
  sorted.forEach((row, idx) => {
    let group = groups.find((g) => g.boss === row.boss.boss && minutes(row.wall) - minutes(g.wall) <= LOOT_SAME_KILL_MINUTES);
    if (!group) groups.push((group = { boss: row.boss.boss, wall: row.wall, items: new Map() }));
    let done = results[idx];
    // The game's full name holding a shorter name the guild uses for it
    // ("Magical Rune Slate" logged as "Rune Slate"): that item.
    if (done && !done.matched) {
      const inside = itemNameInside(row.fragment, knownItems);
      if (inside) done = { name: inside, matched: true, confident: true }; // the guild's own name for it, not a guess
    }
    if (done && row.fragment) done = byGrade(done, row, knownItems);
    // The icon: Night Crows' own picture of the item. It names a row whose
    // text named nothing ("WL Piece ortne si" for Piece of the Sky), and
    // overrules text that named another item when it's clearly sure
    // ("Corrupted" read off the Meticulous Aircraft Component row).
    const icon = iconVerdict(row);
    if (icon && (!done || !done.matched) ) done = { name: icon.name, matched: true, confident: icon.sure, byIcon: true };
    else if (icon?.sure && done.name.toLowerCase() !== icon.name.toLowerCase()) {
      const textScore = (row.iconRank || []).find((k) => k.name.toLowerCase() === done.name.toLowerCase())?.score ?? Infinity;
      if (textScore - row.iconRank[0].score >= ICON_SURE_LEAD) done = { name: icon.name, matched: true, confident: true, byIcon: true };
    }
    // A foreign name read a letter off, and the icon says the same item: sure.
    if (row.lang && icon && done?.matched && done.name.toLowerCase() === icon.name.toLowerCase()) done = { ...done, confident: true };
    if (!done || !done.matched) {
      const byIcon = nameFromIcon(row);
      if (byIcon) done = { name: byIcon, matched: true, confident: false };
      else if (!row.fragment) done = { name: NO_NAME, matched: false, confident: false };
      else if ((row.fragment.match(row.lang ? /\p{L}/gu : /[A-Za-z]/g) || []).length < (row.lang ? 2 : 5)) return; // a scrap, not an item
    }
    const key = done.matched ? done.name : `?${(row.fragment || NO_NAME).toLowerCase()}`;
    const item = group.items.get(key) || { name: done.name, fragment: row.fragment || NO_NAME, matched: done.matched, confident: true, quantity: 0 };
    item.quantity += row.quantity || 1;
    item.confident = item.confident && done.confident !== false;
    group.items.set(key, item);
  });
  return groups.map((g) => ({ ...g, items: [...g.items.values()].sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name)) }));
}

// The longest known item name (8+ letters, spaces and symbols ignored) found
// whole inside a loot-list name, or null.
const squashName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
function itemNameInside(fragment, knownItems) {
  const f = squashName(fragment);
  let best = null;
  for (const name of new Set(knownItems.map((k) => k.name))) {
    const k = squashName(name);
    if (k.length >= 8 && f.includes(k) && (!best || k.length > squashName(best).length)) best = name;
  }
  return best;
}

// The icon's frame color is the item's grade (lib/lootOcr.js frameColor;
// grades per item in lib/itemGrades.json, from nightcrows.th.gl). It settles
// what a cut-off name can't:
//  - several items fit the text equally ("...e Scroll of Escalation":
//    Arcane / Higher Arcane / Superior Arcane): the one of the row's grade;
//  - the text names an item of another grade than the frame ("Blessing
//    Stone", Rare, on an Epic frame): the one item of the row's grade whose
//    name contains the text (Brilliant Blessing Stone).
// Items without a known grade are left to the text, as before.
const ITEM_GRADES = require('./itemGrades.json');
const squashText = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// The top grades all look gold on a frame (Legendary orange-gold, Mythic
// pale gold): too close to tell apart from a screenshot, so they count as one.
const gradeFamily = (g) => (g === 'legendary' || g === 'mythic' ? 'legendary' : g);
function byGrade(done, row, knownItems) {
  if (!row.grade) return done;
  row = { ...row, grade: gradeFamily(row.grade) };
  const gradeOf = (name) => (ITEM_GRADES[name] ? gradeFamily(ITEM_GRADES[name]) : null);
  if (done.candidates && done.candidates.length > 1) {
    const fit = done.candidates.filter((n) => gradeOf(n) === row.grade);
    if (fit.length === 1) return { name: fit[0], matched: true, confident: true, byGrade: true };
    return done;
  }
  if (!done.matched || !gradeOf(done.name) || gradeOf(done.name) === row.grade) return done;
  const f = squashText(row.fragment);
  if (!row.lang && f.length < 6) return { ...done, confident: false };
  const ofGrade = [...new Set(knownItems.map((k) => k.name))].filter((n) => gradeOf(n) === row.grade);
  const fit = row.lang ? getOcr().foreignNamesHolding(row.fragment, row.lang, ofGrade) : ofGrade.filter((n) => squashText(n).includes(f));
  if (fit.length === 1) return { name: fit[0], matched: true, confident: true, byGrade: true };
  return { ...done, confident: false }; // the frame disagrees: a guess, shown with ⚠️
}

// "2026-11-25T11:50" (PH wall clock, as the loot list shows it) -> ISO instant.
const wallToIso = (wall) => new Date(Date.parse(`${wall}:00Z`) - BOSS_CHAT_TIMEZONE_OFFSET_MINUTES * 60000).toISOString();

// This boss's kill on the loot list: the group of that boss whose kill time
// is closest to `near` (the post's time, or the record's kill time) -- a
// storage list can hold two kills of one boss, a day apart.
function killOf(groups, boss, near) {
  const at = new Date(near || Date.now()).getTime();
  const gap = (g) => Math.abs(Date.parse(wallToIso(g.wall)) - at);
  return groups.filter((g) => g.boss === boss).sort((a, b) => gap(a) - gap(b))[0] || null;
}

// The screenshots as JPEGs small enough to upload together (Discord allows
// ~10 MB per message for bots): 1600px wide at most, quality stepped down if
// the set is still too big. [{ name: 'shot1.jpg', data, type }].
const UPLOAD_BUDGET = 9 * 1024 * 1024;
async function screenshotsForPost(buffers) {
  const sharp = require('sharp');
  for (const [width, quality] of [[1600, 82], [1400, 72], [1100, 62]]) {
    const files = [];
    for (const [i, b] of buffers.entries()) {
      const data = await sharp(b).rotate().resize({ width, withoutEnlargement: true }).jpeg({ quality, mozjpeg: true }).toBuffer();
      files.push({ name: `shot${i + 1}.jpg`, data, type: 'image/jpeg' });
    }
    if (files.reduce((n, f) => n + f.data.length, 0) <= UPLOAD_BUDGET) return files;
  }
  return [];
}

async function downloadScreenshots(urls) {
  const out = [];
  for (const [i, url] of urls.entries()) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`could not download screenshot ${i + 1} (${res.status})`);
    out.push(Buffer.from(await res.arrayBuffer()));
  }
  return out;
}

// Snaps the OCR readings onto the Members list. Matching uses the member's
// in-game name (what the nameplate shows); a name with a "TAG | Name"
// prefix is also tried by its tail.
// The name as the game shows it: Capital keeps a guild tag in front ("CAP |
// 白熊Kitsune") that nameplates don't have. One name per member: giving the
// matcher both "CAP | 白熊Kitsune" and "白熊Kitsune" made every tagged member
// look like two near-identical members, and it never picks between those --
// so only a perfect read could match them.
const gameName = (name) => {
  const parts = String(name || '').split('|').map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(name || '').trim();
};

// A member whose name (its Latin part, 5+ letters) is inside the readings:
// nameplates often carry a guild prefix OCR garbles ("灰熊Biyoo" read as
// "단기IKBEBiyoo"), so the whole reading matches no one, yet the name is
// plainly there. Inside 2+ separate readings: sure; inside 1: a guess.
const CONTAINED_MIN = 5;
// The other way round, for blurry nameplates (blue names on snow): a
// reading that is a piece of one member's name -- "lope" of Penelope, the
// rest washed out. 4+ letters, at least half the name, and inside that one
// member's name only; offered as "not sure", never ticked.
const PART_MIN = 4;
function partNames(readings, members) {
  const keyed = members
    .map((m) => ({ m, k: (nameKey(gameName(m.name)).match(/[a-z0-9]+/g) || []).sort((a, b) => b.length - a.length)[0] || '' }))
    .filter((x) => x.k.length >= CONTAINED_MIN);
  const hits = new Map();
  for (const r of readings) {
    for (const text of [r.name, ...(r.alternatives || [])]) {
      for (const t of nameKey(text).match(/[a-z0-9]+/g) || []) {
        if (t.length < PART_MIN) continue;
        const fits = keyed.filter((x) => x.k.includes(t) && t.length * 2 >= x.k.length);
        if (fits.length === 1 && !hits.has(fits[0].m.id)) hits.set(fits[0].m.id, { m: fits[0].m, text });
      }
    }
  }
  return [...hits.values()];
}

function containedNames(readings, members) {
  const keyed = members
    .map((m) => {
      const k = (nameKey(gameName(m.name)).match(/[a-z0-9]+/g) || []).sort((a, b) => b.length - a.length)[0] || '';
      return { m, k };
    })
    .filter((x) => x.k.length >= CONTAINED_MIN);
  const hits = new Map(); // member id -> { m, texts: Set }
  for (const r of readings) {
    for (const text of [r.name, ...(r.alternatives || [])]) {
      const t = nameKey(text);
      // The longest member name inside this reading (Penelope over Pene...).
      const inside = keyed.filter((x) => t.includes(x.k)).sort((a, b) => b.k.length - a.k.length)[0];
      if (!inside) continue;
      const h = hits.get(inside.m.id) || { m: inside.m, texts: new Set() };
      h.texts.add(t);
      hits.set(inside.m.id, h);
    }
  }
  return [...hits.values()];
}

function matchMembers(perScreenshot, members) {
  const roster = [];
  const byRosterName = new Map();
  for (const m of members) {
    const v = gameName(m.name);
    const k = v.toLowerCase();
    if (!v || byRosterName.has(k)) continue;
    byRosterName.set(k, m);
    roster.push(v);
  }
  const matched = matchToRoster(perScreenshot.flat(), roster).filter((n) => n.status !== 'unknown');
  const sure = new Map();
  const unsure = new Map();
  for (const n of matched) {
    const member = byRosterName.get(n.name.toLowerCase());
    if (!member) continue;
    if (n.status === 'exact' || n.confident) {
      sure.set(member.id, { id: member.id, name: member.name });
      unsure.delete(member.id);
    } else if (!sure.has(member.id) && !unsure.has(member.id)) {
      unsure.set(member.id, { id: member.id, name: member.name, readAs: n.readAs });
    }
  }
  for (const { m, texts } of containedNames(perScreenshot.flat(), members)) {
    if (sure.has(m.id)) continue;
    if (texts.size >= 2) {
      sure.set(m.id, { id: m.id, name: m.name });
      unsure.delete(m.id);
    } else if (!unsure.has(m.id)) {
      unsure.set(m.id, { id: m.id, name: m.name, readAs: [...texts][0] });
    }
  }
  for (const { m, text } of partNames(perScreenshot.flat(), members)) {
    if (!sure.has(m.id) && !unsure.has(m.id)) unsure.set(m.id, { id: m.id, name: m.name, readAs: text });
  }
  const byName = (a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
  return { sure: [...sure.values()].sort(byName), unsure: [...unsure.values()].sort(byName) };
}

// A typed-list post with screenshots: the website's typed-list sync logs
// its names (as before), but never looks at the screenshots -- so a loot
// list posted with typed names was lost. Once that record exists, read the
// screenshots' loot list and add the loot and the exact kill time to it,
// then redraw the record message. Only when the record has no loot yet, so
// nothing is counted twice.
const TYPED_RECORD_WAIT_MS = 6 * 60 * 1000;
async function addLootFromTypedPost(msg, ctx, status) {
  const channelId = msg.channel_id;
  // The typed-list sync runs every minute: wait for its record.
  let sessionId = null;
  for (const started = Date.now(); !sessionId && Date.now() - started < TYPED_RECORD_WAIT_MS; ) {
    const { rows } = await sql`SELECT session_id FROM cave_attendance_logged_messages WHERE message_id = ${msg.id}`.catch(() => ({ rows: [] }));
    sessionId = rows[0]?.session_id || null;
    if (!sessionId) await new Promise((r) => setTimeout(r, 15000));
  }
  if (!sessionId) return 'typed post: no record yet -- loot not read';
  const { rows: [session] } = await sql`SELECT id, run, killed_at FROM cave_sessions WHERE id = ${sessionId}`;
  if (!session) return 'typed post: record gone';
  const { rows: [{ n }] } = await sql`SELECT COUNT(*)::int AS n FROM cave_records WHERE session_id = ${sessionId}`;
  if (n) return 'typed post: record already has loot';

  status(`${session.run}: reading the loot list`);
  const { readLootList, mergeLootScreenshots } = getOcr();
  const lists = [];
  for (const buffer of await downloadScreenshots(imageUrlsOf(msg))) {
    const rows = await readLootList(buffer, { boss: session.run }).catch(() => null);
    if (rows) lists.push(rows);
  }
  const lootRows = mergeLootScreenshots(lists);
  await attachIconMatches(lootRows);
  const kill = killOf(buildLootGroups(lootRows, ctx.knownItems), session.run, session.killed_at || msg.timestamp);
  if (!kill) return lootRows.length ? 'typed post: loot list is another boss\'s' : 'typed post: no loot list';

  // No Review to warn on here: said on the items and on the record.
  const overCount = lootCountWarning(lootRows);
  const note = (i) => (overCount ? `From the loot list screenshot (OCR) -- ${lootRows.length} rows read but the storage holds ${lootRows.stored}, may be counted twice: please check it` : !i.matched
    ? 'From the loot list screenshot (OCR) -- name not recognized, saved as read: please check it'
    : !i.confident ? 'From the loot list screenshot (OCR) -- best guess for a cut-off name: please check it'
      : 'From the loot list screenshot (OCR)');
  const crypto = require('crypto');
  for (const i of kill.items) {
    const name = i.matched ? i.name : String(i.fragment || '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N})']+$/gu, '').replace(/\s+/g, ' ').trim();
    if (!name) continue;
    await sql`INSERT INTO cave_records (id, session_id, item, quantity, notes) VALUES (${crypto.randomUUID()}, ${sessionId}, ${name}, ${i.quantity}, ${note(i)})`;
  }
  // The loot list's kill time, when the post didn't give one; and the boss
  // timer moved to it, as a screenshot Save does.
  const killedAt = wallToIso(kill.wall);
  if (!session.killed_at) await sql`UPDATE cave_sessions SET killed_at = ${killedAt} WHERE id = ${sessionId}`;
  const { rows: [timer] } = await sql`SELECT id, name, last_killed_at FROM boss_timers WHERE LOWER(name) = LOWER(${session.run})`;
  if (timer) {
    await sql`INSERT INTO boss_kill_history (id, boss_id, boss_name, killed_at, source, discord_author, message_id) VALUES (${crypto.randomUUID()}, ${timer.id}, ${timer.name}, ${killedAt}, 'discord', 'loot list', ${msg.id})`.catch(() => {});
    await moveTimerToKill(timer.id, killedAt, msg.id);
  }
  // Redraw the record (the bot's reply to the post).
  const recent = await discordApi(`/channels/${channelId}/messages?after=${msg.id}&limit=20`).catch(() => []);
  const record = (recent || []).find((m) => m.author?.bot && m.message_reference?.message_id === msg.id);
  if (record) await redrawRecord(channelId, record.id, sessionId, overCount ? '⚠️ loot added, but some may be counted twice: please check it' : '🎁 loot added from the screenshot').catch((err) => console.error('cave OCR: record redraw failed:', err.message));
  return `typed post: ${kill.items.length} loot item(s) added from the loot list`;
}

/**
 * Reads one post and posts its Review. Never throws: failures are marked ❌
 * with a reply saying why.
 * @param {object} msg  Discord REST-shaped message
 * @param {{ onStatus?: (text: string|null) => void, ctx?: object }} [opts]
 * @returns {Promise<string>} what happened, for the bot's log
 */
// `replace`: a Review already posted for this post (still unsaved) -- it's
// read again and that Review is updated in place (refreshOpenReviews), with
// whoever was ticked on it kept ticked.
async function reviewScreenshotPost(msg, { onStatus = null, ctx = null, replace = null } = {}) {
  const channelId = msg.channel_id;
  const status = (t) => { try { onStatus?.(t); } catch { /* status only */ } };
  ctx = ctx || (await loadContext());
  if (replace) return refreshReview(msg, replace, ctx, status);
  // Typed names + screenshots: the typed-list sync logs the names; read the
  // loot list into that record. (Checked before classifyPost, which may
  // already see the post as logged by the sync.)
  if (!msg.author?.bot && imageUrlsOf(msg).length) {
    const boss = findBoss(msg.content, ctx.bosses);
    const typed = extractNameTokens(msg.content, boss).filter((t) => matchMemberForToken(t, ctx.members));
    if (boss && typed.length) {
      try {
        return await addLootFromTypedPost(msg, ctx, status);
      } catch (err) {
        return `typed post: loot not read (${err.message})`;
      } finally {
        status(null);
      }
    }
  }
  const { take, reason } = await classifyPost(msg, ctx);
  if (!take) return `skipped: ${reason}`;

  const boss = findBoss(msg.content, ctx.bosses);
  if (!boss) {
    await setMark(channelId, msg.id, MARK_FAILED).catch(() => {});
    await reply(channelId, msg.id, {
      content: "❌ I couldn't find a boss name in this post. Post the screenshots again with the boss's name in the message (as on the Boss Timers list), e.g. `Frenzied Tigdal`.",
    }).catch((err) => console.error('cave OCR: could not ask for the boss name:', err.message));
    return 'refused: no boss name';
  }

  const author = msg.author || {};
  const authorName = (msg.member?.nick || author.global_name || author.username || 'someone').trim();
  const explicit = parseTimeOfDeathMessage(msg.content, msg.timestamp);
  const localPosted = new Date(new Date(msg.timestamp).getTime() + BOSS_CHAT_TIMEZONE_OFFSET_MINUTES * 60000);
  const dateMatch = extractDateFromText(msg.content, localPosted.getUTCFullYear());
  const date = dateMatch ? dateMatch.date : localPosted.toISOString().slice(0, 10);

  await setMark(channelId, msg.id, MARK_READING).catch((err) => console.error('cave OCR: mark failed:', err.message));
  const urls = imageUrlsOf(msg);
  const progress = await startProgress(channelId, msg.id, boss, status);
  try {
    await progress.step(`downloading ${urls.length} screenshot${urls.length === 1 ? '' : 's'}`, 0.03);
    const buffers = await downloadScreenshots(urls);
    const { nameLists: perScreenshot, lootRows } = await splitScreenshots(buffers, (i, n) =>
      progress.step(`screenshot ${i + 1} of ${n}`, 0.1 + (0.75 * i) / n), boss
    );
    await progress.step(lootRows.length ? 'matching names and loot' : 'matching names', 0.9);
    const { sure, unsure } = matchMembers(perScreenshot, ctx.members);
    const readCount = perScreenshot.reduce((n, l) => n + l.length, 0);
    if (lootRows.length) await attachIconMatches(lootRows);
    const groups = lootRows.length ? buildLootGroups(lootRows, ctx.knownItems) : [];
    // This boss's kill on the loot list. Its kill time is exact (the list
    // shows it), so it sets the Date and Time of Death over the post's.
    const kill = killOf(groups, boss, msg.timestamp);
    const killedAt = kill ? wallToIso(kill.wall) : explicit ? explicit.killedAt : null;
    const review = buildReviewMessage({
      boss,
      date: kill ? kill.wall.slice(0, 10) : date,
      killedAt,
      postedAt: msg.timestamp,
      sure,
      unsure,
      loot: kill ? kill.items : null,
      // The loot list is another boss's (e.g. an old screenshot reused):
      // name that boss and its kill time so the poster sees what to fix.
      lootWarning: lootRows.length && !kill
        ? `The loot list in this post is for **${groups.map((g) => `${g.boss} (killed ${g.wall.slice(5, 10).replace('-', '/')} ${g.wall.slice(11)})`).join(', ') || 'another boss'}**, not ${boss}, so its loot isn't included. Post the loot list of this ${boss} kill (Union Storage), and Cancel this Review.`
        : null,
      lootCheck: kill ? lootCountWarning(lootRows) : null,
      notes: [
        `${buffers.length} screenshot${buffers.length === 1 ? '' : 's'} read`,
        `${readCount} nameplate${readCount === 1 ? '' : 's'} found`,
        kill ? 'date & Time of Death from the loot list' : explicit ? null : 'no "Time of Death:" line',
        !lootRows.length ? 'no loot list in this post' : null,
        BOT_VERSION,
      ].filter(Boolean),
      authorId: author.id,
      authorName,
      channelId,
      messageId: msg.id,
    });
    await progress.step('posting the Review', 0.97);
    // The screenshots go up with the Review (and stay on the saved record),
    // so whoever checks it sees them right there -- even if the original
    // post is deleted later. If the upload fails, the Review goes without.
    const shots = await screenshotsForPost(buffers).catch((err) => (console.error('cave OCR: screenshots not prepared:', err.message), []));
    const ref = { message_reference: { message_id: msg.id, fail_if_not_exists: false }, allowed_mentions: { parse: [] } };
    const uploaded = shots.length
      ? await discordUpload(`/channels/${channelId}/messages`, { ...review, ...ref, embeds: screenshotEmbeds(review.embeds[0], shots.map((s) => s.name)) }, shots)
        .catch((err) => (console.error('cave OCR: screenshots not attached:', err.message), null))
      : null;
    if (!uploaded) await reply(channelId, msg.id, review);
    await setMark(channelId, msg.id, MARK_REVIEW).catch(() => {});
    return `review posted: ${boss} ${kill ? kill.wall : date}, ${sure.length} sure, ${unsure.length} not sure${kill ? `, ${kill.items.length} loot items` : ''}`;
  } catch (err) {
    console.error('cave OCR: review failed:', err);
    await setMark(channelId, msg.id, MARK_FAILED).catch(() => {});
    await reply(channelId, msg.id, { content: "❌ I couldn't read these screenshots. Try again, or post a typed attendee list instead." }).catch(() => {});
    return `failed: ${err.message}`;
  } finally {
    await progress.done();
    status(null);
  }
}

// The poster's name as the server shows it ("CAP | Kurashi"). A post fetched
// by message ID carries no server nickname, only the account's own name
// ("Games") -- so the nickname is looked up.
async function posterName(msg) {
  const author = msg.author || {};
  let nick = msg.member?.nick || null;
  if (!nick && author.id) {
    const guildId = msg.guild_id || process.env.DISCORD_GUILD_ID
      || (await discordApi(`/channels/${msg.channel_id}`).catch(() => null))?.guild_id;
    if (guildId) nick = (await discordApi(`/guilds/${guildId}/members/${author.id}`).catch(() => null))?.nick || null;
  }
  return (nick || author.global_name || author.username || 'someone').trim();
}

// Reads an unsaved Review's post again with the current reader and updates
// the Review in place: new loot, names, notes. Members ticked on it stay
// ticked (the reader's picks, or ones someone ticked or added with ➕); its
// screenshots stay as they are.
async function refreshReview(msg, review, ctx, status) {
  const channelId = msg.channel_id;
  const boss = findBoss(msg.content, ctx.bosses);
  if (!boss) return 'refresh skipped: no boss name';
  const urls = imageUrlsOf(msg);
  if (!urls.length) return 'refresh skipped: the post has no screenshots';
  status(`${boss}: reading again`);
  try {
    const buffers = await downloadScreenshots(urls);
    const { nameLists: perScreenshot, lootRows } = await splitScreenshots(buffers, async () => {}, boss);
    const found = matchMembers(perScreenshot, ctx.members);
    // Ticked on the Review now: kept ticked.
    const ticked = [];
    for (const row of review.components || []) {
      const c = row.components?.[0];
      if (c?.type !== 3) continue;
      for (const o of c.options || []) if (o.default && !ticked.some((t) => t.id === o.value)) ticked.push({ id: o.value, name: o.label });
    }
    const byName = (a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
    const sure = [...new Map([...found.sure, ...ticked].map((m) => [m.id, m])).values()].sort(byName);
    const unsure = found.unsure.filter((m) => !sure.some((x) => x.id === m.id));
    const readCount = perScreenshot.reduce((n, l) => n + l.length, 0);
    if (lootRows.length) await attachIconMatches(lootRows);
    const groups = lootRows.length ? buildLootGroups(lootRows, ctx.knownItems) : [];
    const kill = killOf(groups, boss, msg.timestamp);
    const explicit = parseTimeOfDeathMessage(msg.content, msg.timestamp);
    const localPosted = new Date(new Date(msg.timestamp).getTime() + BOSS_CHAT_TIMEZONE_OFFSET_MINUTES * 60000);
    const dateMatch = extractDateFromText(msg.content, localPosted.getUTCFullYear());
    const date = dateMatch ? dateMatch.date : localPosted.toISOString().slice(0, 10);
    const meta = reviewMeta(review) || {};
    const author = msg.author || {};
    const fresh = buildReviewMessage({
      boss,
      date: kill ? kill.wall.slice(0, 10) : date,
      killedAt: kill ? wallToIso(kill.wall) : explicit ? explicit.killedAt : null,
      postedAt: msg.timestamp,
      sure,
      unsure,
      loot: kill ? kill.items : null,
      lootWarning: lootRows.length && !kill
        ? `The loot list in this post is for **${groups.map((g) => `${g.boss} (killed ${g.wall.slice(5, 10).replace('-', '/')} ${g.wall.slice(11)})`).join(', ') || 'another boss'}**, not ${boss}, so its loot isn't included. Post the loot list of this ${boss} kill (Union Storage), and Cancel this Review.`
        : null,
      lootCheck: kill ? lootCountWarning(lootRows) : null,
      notes: [
        `${buffers.length} screenshot${buffers.length === 1 ? '' : 's'} read`,
        `${readCount} nameplate${readCount === 1 ? '' : 's'} found`,
        kill ? 'date & Time of Death from the loot list' : explicit ? null : 'no "Time of Death:" line',
        !lootRows.length ? 'no loot list in this post' : null,
        BOT_VERSION,
        '🔄 read again with the updated reader',
      ].filter(Boolean),
      authorId: meta.authorId || author.id,
      authorName: await posterName(msg),
      channelId,
      messageId: msg.id,
    });
    // Reading took a while: if the Review was saved or cancelled meanwhile,
    // leave it -- writing it back brought a saved record's Save button back
    // (and a second Save then found the kill "already logged").
    const [current, { rows: logged }] = await Promise.all([
      discordApi(`/channels/${channelId}/messages/${review.id}`).catch(() => null),
      sql`SELECT 1 FROM cave_attendance_logged_messages WHERE message_id = ${msg.id}`,
    ]);
    if (!current || !reviewMeta(current) || logged.length) return 'refresh skipped: the Review was saved or cancelled meanwhile';
    // Its screenshots: the ones already on the Review.
    const shots = (review.attachments || []).filter((a) => /^shot\d+\.(jpe?g|png|webp)$/i.test(a.filename || ''));
    await discordApi(`/channels/${channelId}/messages/${review.id}`, {
      method: 'PATCH',
      body: {
        ...fresh,
        embeds: shots.length ? screenshotEmbeds(fresh.embeds[0], shots.map((a) => a.filename)) : fresh.embeds,
        attachments: shots.map((a) => ({ id: a.id })),
      },
    });
    return `review refreshed: ${boss}, ${sure.length} ticked, ${unsure.length} not sure${kill ? `, ${kill.items.length} loot items` : ''}`;
  } finally {
    status(null);
  }
}

// Unsaved Reviews of the last day, each read again and updated in place
// (refreshReview) -- so a fix to the reader reaches Reviews still waiting
// for Save. `enqueue(review, post)` runs one (one OCR job at a time).
const REFRESH_HOURS = 24;
async function openReviews(channelId) {
  const msgs = await discordApi(`/channels/${channelId}/messages?limit=100`);
  const since = Date.now() - REFRESH_HOURS * 60 * 60 * 1000;
  const out = [];
  for (const m of msgs || []) {
    if (!m.author?.bot || new Date(m.timestamp).getTime() < since) continue;
    const meta = reviewMeta(m);
    if (!meta?.messageId) continue; // no Save button: saved, cancelled, or not a Review
    const post = await discordApi(`/channels/${meta.channelId || channelId}/messages/${meta.messageId}`).catch(() => null);
    if (post) out.push({ review: m, post });
  }
  return out;
}

module.exports = { BOT_VERSION, openReviews, reviewScreenshotPost, classifyPost, loadContext, matchMembers, findBoss, imageUrlsOf, buildLootGroups, attachIconMatches };
