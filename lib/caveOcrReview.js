// Screenshot posts in #cave-attendance -> Review -> Save.
//
// A member posts battle screenshots plus the boss name in #cave-attendance
// (no typed name list). The PC bot (discord-bot/) reads the nameplates with
// OCR (lib/caveOcrScan.js) and replies with a Review built here: the names
// it's sure of are ticked, "not sure" guesses are listed unticked with what
// the screenshot read, and "➕ Add a missed member" searches the Members
// list. Save logs the ticked members as a cave session, exactly like a
// typed-list post synced by lib/app.js; Cancel drops it. Only the poster or
// a Discord admin can use the buttons.
//
// Same design as Sovereign's boss-post Review: everything the Review needs
// lives in the Review message itself -- the dropdowns' ticked options (their
// values are member ids), the Boss / Date / Time of Death fields, and the
// poster plus the original post in the Save button's id. So the buttons are
// answered by the website (/api/discord/interactions) whether or not the PC
// is on, and nothing is stored until Save.
//
// The original post is marked: 🔍 while reading, 📝 once its Review is up,
// ✅ saved, ❌ cancelled or unreadable.
//
// No OCR in this file: the website loads it, and must not pull in
// tesseract.js / sharp.
const crypto = require('crypto');
const { sql, ensureSchema } = require('./db');
const { moveTimerToKill } = require('./bossKillTime');
const { normalizeNameToken, nameMatchCandidates, matchMemberForToken } = require('./caveText');

const SITE_BASE_URL = (process.env.SITE_BASE_URL || 'https://capital-records.vercel.app').replace(/\/+$/, '');

const PREFIX = 'caveocr:';
const PICK_PREFIX = 'caveocr:pick:'; // + row index, or "s" for the search row
const SEARCH_ROW_ID = 'caveocr:pick:s';
const SAVE_PREFIX = 'caveocr:save:'; // + authorId:channelId:messageId
const ADD_ID = 'caveocr:add';
const ADD_FORM_ID = 'caveocr:addform';
const CANCEL_ID = 'caveocr:cancel';

const MARK_READING = '🔍';
const MARK_REVIEW = '📝';
const MARK_SAVED = '✅';
const MARK_FAILED = '❌';
const NOT_SURE_PREFIX = 'not sure · read as ';
// Discord: 25 options per dropdown, 5 rows per message. Up to 3 attendee
// dropdowns + the search row + the buttons row.
const OPTIONS_PER_SELECT = 25;
const MAX_SELECTS = 3;

// ─── Discord REST (bot token) ───────────────────────────────────────────

async function discordApi(path, { method = 'GET', body } = {}) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) throw new Error('DISCORD_BOT_TOKEN is not set');
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://discord.com/api/v10${path}`, {
      method,
      headers: { Authorization: `Bot ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    // Retry rate limits only on idempotent calls: a retried POST can
    // double-post if Discord's first answer was just ambiguous.
    if (res.status === 429 && attempt < 2 && method !== 'POST') {
      const info = await res.clone().json().catch(() => ({}));
      await new Promise((r) => setTimeout(r, Math.ceil((info.retry_after || 1) * 1000) + 150));
      continue;
    }
    if (!res.ok) throw new Error(`Discord ${method} ${path} failed (${res.status}): ${await res.text()}`);
    return res.status === 204 ? null : res.json();
  }
}

const reactionPath = (channelId, messageId, emoji) =>
  `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`;

// Leaves exactly one of the bot's marks on the original post.
async function setMark(channelId, messageId, emoji) {
  for (const old of [MARK_READING, MARK_REVIEW, MARK_SAVED, MARK_FAILED]) {
    if (old !== emoji) await discordApi(reactionPath(channelId, messageId, old), { method: 'DELETE' }).catch(() => {});
  }
  await discordApi(reactionPath(channelId, messageId, emoji), { method: 'PUT' });
}

// ─── Building the Review ────────────────────────────────────────────────

function escapeMarkdown(text) {
  return String(text ?? '').replace(/([\\*_~`|>])/g, '\\$1');
}

function reviewTitle(boss, n) {
  return `Review · ${boss} · ${n} to log`;
}

/**
 * @param {object} p
 * @param {string} p.boss       exact Boss Timers spelling
 * @param {string} p.date       YYYY-MM-DD (PH calendar date)
 * @param {string|null} p.killedAt  ISO instant from a "Time of Death:" line, or null
 * @param {Array<{id: string, name: string}>} p.sure
 * @param {Array<{id: string, name: string, readAs: string}>} p.unsure
 * @param {string[]} p.notes    footer notes
 */
function buildReviewMessage({ boss, date, killedAt, postedAt = null, sure, unsure, loot = null, lootWarning = null, lootCheck = null, notes = [], authorId, authorName, channelId, messageId }) {
  const fields = [{ name: 'Boss', value: escapeMarkdown(boss), inline: true }, ...whenFields(date, killedAt, postedAt)];
  if (loot?.length) fields.push(...lootFields(loot));
  // A loot list that couldn't be used (another boss's): said in plain sight,
  // not in the footer -- the loot is simply missing otherwise.
  if (lootWarning) fields.push({ name: '⚠️ Loot not added', value: lootWarning.slice(0, 1024) });
  if (lootCheck) fields.push({ name: '⚠️ Check the loot', value: lootCheck.slice(0, 1024) });

  const options = [
    ...sure.map((m) => ({ label: m.name.slice(0, 100), value: m.id, default: true })),
    ...unsure.map((m) => ({ label: m.name.slice(0, 100), value: m.id, default: false, description: `${NOT_SURE_PREFIX}${m.readAs || '?'}`.slice(0, 100) })),
  ].slice(0, OPTIONS_PER_SELECT * MAX_SELECTS);
  const dropped = sure.length + unsure.length - options.length;

  const rows = [];
  for (let i = 0; i < options.length; i += OPTIONS_PER_SELECT) {
    const chunk = options.slice(i, i + OPTIONS_PER_SELECT);
    rows.push({ type: 1, components: [{
      type: 3,
      custom_id: `${PICK_PREFIX}${rows.length}`,
      placeholder: options.length > OPTIONS_PER_SELECT ? `Attendees (${i + 1}-${i + chunk.length})` : "Attendees -- untick anyone who wasn't there",
      min_values: 0,
      max_values: chunk.length,
      options: chunk,
    }] });
  }

  const embed = {
    color: 0xf1c40f,
    author: { name: reviewTitle(boss, sure.length) },
    description: [
      '**Nothing is saved yet.**',
      "Untick anyone who wasn't there, tick anyone under *not sure* who was, ➕ add anyone the screenshots missed -- then press **Save**.",
      options.length ? null : '\nNo member names could be read -- use ➕ to add them, or Cancel and post a typed list instead.',
    ].filter(Boolean).join('\n'),
    fields,
    footer: {
      text: [
        ...notes,
        dropped > 0 ? `${dropped} more names didn't fit -- add them with ➕` : null,
        `posted by ${authorName}`,
        `only ${authorName} or an admin can use these buttons`,
      ].filter(Boolean).join(' · ').slice(0, 2048),
    },
  };
  return { embeds: [embed], components: [...rows, reviewButtons({ authorId, channelId, messageId }, sure.length)] };
}

function reviewButtons({ authorId, channelId, messageId }, picked, disabled = false) {
  return { type: 1, components: [
    { type: 2, style: 3, custom_id: `${SAVE_PREFIX}${authorId}:${channelId}:${messageId}`, label: disabled ? 'Saving…' : `Save (${picked})`, disabled },
    { type: 2, style: 1, custom_id: ADD_ID, label: '➕ Add a missed member', disabled },
    { type: 2, style: 2, custom_id: CANCEL_ID, label: 'Cancel', disabled },
  ] };
}

// ─── Reading a Review back ──────────────────────────────────────────────

function reviewMeta(message) {
  for (const row of message?.components || []) {
    for (const c of row.components || []) {
      if (String(c.custom_id || '').startsWith(SAVE_PREFIX)) {
        const [authorId, channelId, messageId] = c.custom_id.slice(SAVE_PREFIX.length).split(':');
        return { authorId, channelId, messageId };
      }
    }
  }
  return null;
}

// Member ids ticked across all dropdowns. `changed` is the dropdown the
// current interaction just changed (the message still shows its old ticks).
function pickedIn(message, changed = null) {
  const picked = [];
  for (const row of message?.components || []) {
    const c = row.components?.[0];
    if (c?.type !== 3) continue;
    const values = changed && c.custom_id === changed.id ? changed.values : (c.options || []).filter((o) => o.default).map((o) => o.value);
    for (const v of values) if (!picked.includes(v)) picked.push(v);
  }
  return picked;
}

// The loot-list items, as "Loots" field lines -- all of them are saved:
//   "Frozen Tear ×3"                read for sure
//   "Avitz Knights Gloves ×1 ⚠️"   the best guess for a cut-off name
//   "spius Knights Gloves ×1 ❓"   no known item fits: saved as read, with a
//                                  note on the record to fix the name
// Save reads these lines back, so the format is the contract.
const LOOT_TITLE = 'Loots';
const LOOT_LINE = /^(.+) ×(\d+)( ⚠️| ❓)?$/;
const LOOT_LEGEND = '⚠️ best guess · ❓ not recognized, saved as read -- all saved; fix names on the website';
function lootFields(loot) {
  const total = loot.reduce((n, i) => n + i.quantity, 0);
  const lines = loot.map((i) =>
    i.matched
      ? `${escapeMarkdown(i.name)} ×${i.quantity}${i.confident ? '' : ' ⚠️'}`
      : `${escapeMarkdown(cleanFragment(i.fragment))} ×${i.quantity} ❓`
  );
  if (loot.some((i) => !i.matched || !i.confident)) lines.push(`-# ${LOOT_LEGEND}`);
  return chunkFields(`${LOOT_TITLE} (${total})`, lines);
}
// A name as read off the list, tidied up for saving: no stray symbols at
// the ends, single spaces.
function cleanFragment(text) {
  return String(text || '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N})']+$/gu, '').replace(/\s+/g, ' ').trim() || '(unreadable item)';
}
function lootIn(message) {
  const items = new Map();
  for (const f of message?.embeds?.[0]?.fields || []) {
    if (!f.name.startsWith(LOOT_TITLE)) continue;
    for (const line of String(f.value || '').split('\n')) {
      const m = LOOT_LINE.exec(line.trim());
      if (!m) continue; // the legend line, anything else
      const name = m[1].replace(/\\(.)/g, '$1');
      const e = items.get(name) || { quantity: 0, unknown: m[3] === ' ❓', guess: m[3] === ' ⚠️' };
      e.quantity += Number(m[2]);
      items.set(name, e);
    }
  }
  return [...items].map(([name, e]) => ({ name, quantity: e.quantity, unknown: e.unknown, guess: e.guess }));
}

function embedField(message, name) {
  return message?.embeds?.[0]?.fields?.find((f) => f.name === name)?.value || '';
}

// The Date and Time fields of a Review and of the saved record, always both:
//   Date  2026-11-30 · Monday
//   Time  2:36 AM               the kill's Time of Death (loot list, or a
//                               typed "Time of Death:" line)
//   Time  9:12 PM (posted)      no Time of Death known: when the screenshots
//                               were posted -- shown only, never saved as the
//                               kill time (old screenshots are often posted
//                               late, and that time would move boss timers).
// Times are Discord timestamps, so each viewer sees their own clock.
const POSTED_MARK = ' (posted)';
function whenFields(date, killedAt, postedAt) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date || '')
    ? new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })
    : '';
  const fields = [{ name: 'Date', value: day ? `${date} · ${day}` : String(date || '?'), inline: true }];
  const unix = (iso) => Math.floor(new Date(iso).getTime() / 1000);
  if (killedAt) fields.push({ name: 'Time', value: `<t:${unix(killedAt)}:t>`, inline: true });
  else if (postedAt) fields.push({ name: 'Time', value: `<t:${unix(postedAt)}:t>${POSTED_MARK}`, inline: true });
  return fields;
}

function reviewFacts(message) {
  const boss = embedField(message, 'Boss').replace(/\\(.)/g, '$1');
  const date = embedField(message, 'Date').slice(0, 10);
  const timeField = embedField(message, 'Time') || embedField(message, 'Time of Death'); // (older Reviews)
  const t = /<t:(\d+)/.exec(timeField);
  const at = t ? new Date(Number(t[1]) * 1000).toISOString() : null;
  const posted = timeField.includes(POSTED_MARK);
  return { boss, date, killedAt: posted ? null : at, postedAt: posted ? at : null };
}

// ─── Screenshots on the Review / record ─────────────────────────────────
// The post's screenshots are uploaded with the Review (lib/caveOcrScan.js)
// and shown as galleries: Discord groups up to 4 images into one gallery
// when their embeds share a url, so each group of 4 gets its own url.
const SHOTS_PER_GALLERY = 4;
function screenshotEmbeds(main, filenames) {
  if (!filenames.length) return [{ ...main, url: undefined, image: undefined }];
  const groupUrl = (g) => `${SITE_BASE_URL}/#/caves?shots=${g}`;
  const embeds = [];
  filenames.forEach((name, i) => {
    const g = Math.floor(i / SHOTS_PER_GALLERY);
    const image = { url: `attachment://${name}` };
    if (i === 0) embeds.push({ ...main, url: groupUrl(0), image });
    else if (i % SHOTS_PER_GALLERY === 0) embeds.push({ color: main.color, url: groupUrl(g), image, description: '​' });
    else embeds.push({ url: groupUrl(g), image });
  });
  return embeds.slice(0, 10);
}
// The screenshot files on a Review / record message: [{ id, filename }].
// Discord leaves files shown inside an embed out of the message's
// `attachments` -- so they're also found by the embeds' image links
// (".../attachments/<channel>/<file id>/shot1.jpg"). Looking only at
// `attachments` found none, and every Save and redraw dropped the screenshots.
const SHOT_FILE = /^shot\d+\.(jpe?g|png|webp)$/i;
function postScreenshots(message) {
  const found = new Map();
  for (const a of message?.attachments || []) {
    if (SHOT_FILE.test(a.filename || '')) found.set(a.filename, { id: a.id, filename: a.filename });
  }
  for (const e of message?.embeds || []) {
    const m = /\/attachments\/\d+\/(\d+)\/([^/?#]+)/.exec(e.image?.url || '');
    if (m && SHOT_FILE.test(m[2]) && !found.has(m[2])) found.set(m[2], { id: m[1], filename: m[2] });
  }
  return [...found.values()].sort((a, b) => a.filename.localeCompare(b.filename, 'en', { numeric: true }));
}

// Posts a message with files (multipart): `files` is [{ name, data, type }].
async function discordUpload(path, payload, files) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) throw new Error('DISCORD_BOT_TOKEN is not set');
  const form = new FormData();
  form.append('payload_json', JSON.stringify({ ...payload, attachments: files.map((f, i) => ({ id: i, filename: f.name })) }));
  files.forEach((f, i) => form.append(`files[${i}]`, new Blob([f.data], { type: f.type || 'image/jpeg' }), f.name));
  const res = await fetch(`https://discord.com/api/v10${path}`, { method: 'POST', headers: { Authorization: `Bot ${token}` }, body: form });
  if (!res.ok) throw new Error(`Discord upload ${path} failed (${res.status}): ${await res.text()}`);
  return res.json();
}

function cleanEmbed(e = {}) {
  return {
    color: e.color,
    description: e.description,
    author: e.author?.name ? { name: e.author.name } : undefined,
    fields: (e.fields || []).map((f) => ({ name: f.name, value: f.value, inline: f.inline })),
    footer: e.footer?.text ? { text: e.footer.text } : undefined,
  };
}

// The Review again with ticks (and optionally a new search row) updated.
function updatedReview(message, { changed = null, searchRow = undefined } = {}) {
  const meta = reviewMeta(message);
  const picked = pickedIn(message, changed);
  const rows = [];
  for (const row of message.components || []) {
    const c = row.components?.[0];
    if (c?.type !== 3) continue;
    if (c.custom_id === SEARCH_ROW_ID && searchRow !== undefined) continue; // replaced below
    rows.push({ type: 1, components: [{
      type: 3, custom_id: c.custom_id, placeholder: c.placeholder, min_values: 0, max_values: c.max_values,
      options: (c.options || []).map((o) => ({ label: o.label, value: o.value, default: picked.includes(o.value), ...(o.description ? { description: o.description } : {}) })),
    }] });
  }
  if (searchRow) rows.push(searchRow);
  const embed = cleanEmbed(message.embeds?.[0]);
  const { boss } = reviewFacts(message);
  embed.author = { name: reviewTitle(boss || '?', picked.length) };
  // The screenshots stay on the Review as they are.
  const shots = postScreenshots(message);
  return {
    embeds: screenshotEmbeds(embed, shots.map((s) => s.filename)),
    attachments: shots.map((s) => ({ id: s.id })),
    components: [...rows, reviewButtons(meta, picked.length)],
  };
}

// ➕: members matching what was typed, as an extra dropdown. Members
// already listed are left out; ticks from an earlier search are kept.
async function reviewSearchRow(message, q) {
  const listed = new Set();
  let keep = [];
  for (const row of message.components || []) {
    const c = row.components?.[0];
    if (c?.type !== 3) continue;
    if (c.custom_id === SEARCH_ROW_ID) keep = (c.options || []).filter((o) => o.default);
    else for (const o of c.options || []) listed.add(o.value);
  }
  const found = (await searchMembers(q)).filter((m) => !listed.has(m.id) && !keep.some((k) => k.value === m.id));
  const options = [
    ...keep.map((o) => ({ label: o.label, value: o.value, default: true })),
    ...found.map((m) => ({ label: m.name.slice(0, 100), value: m.id, default: false })),
  ].slice(0, OPTIONS_PER_SELECT);
  if (!options.length) return null;
  return { type: 1, components: [{
    type: 3,
    custom_id: SEARCH_ROW_ID,
    placeholder: (found.length ? `Search "${q}" -- tick who was there` : `Nothing new for "${q}"`).slice(0, 150),
    min_values: 0,
    max_values: options.length,
    options,
  }] };
}

// Any language: Korean, Thai, Cyrillic... count as letters here.
// (normalizeNameToken, used for typed lists, keeps only Latin, kana and
// Han, so "자본" came out empty and found no one.)
const searchKey = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, '');

async function searchMembers(q) {
  const needle = normalizeNameToken(q);
  const wide = searchKey(q);
  if (!needle && !wide) return [];
  await ensureSchema();
  const { rows } = await sql`SELECT id, name, alias FROM members ORDER BY LOWER(name)`;
  return rows
    .filter((m) =>
      (needle && nameMatchCandidates(m).some((c) => c.includes(needle))) ||
      (wide && [m.name, m.alias].some((n) => searchKey(n).includes(wide)))
    )
    .slice(0, OPTIONS_PER_SELECT);
}

// ─── Interactions (answered by the website) ─────────────────────────────

function discordUserName(interaction) {
  const m = interaction.member;
  const u = m?.user || interaction.user || {};
  return (m?.nick || u.global_name || u.username || 'someone').trim();
}

// The poster, or anyone who can manage the server or its messages.
function mayUseReview(interaction, meta) {
  const userId = interaction.member?.user?.id || interaction.user?.id;
  if (meta && userId === meta.authorId) return true;
  const perms = BigInt(interaction.member?.permissions || '0');
  return (perms & 0x8n) !== 0n || (perms & 0x20n) !== 0n || (perms & 0x2000n) !== 0n; // Administrator, Manage Server, Manage Messages
}

const ephemeral = (content) => ({ type: 4, data: { flags: 64, content } });

function chunkFields(title, lines) {
  const fields = [];
  let cur = '';
  for (const line of lines) {
    if (cur && cur.length + line.length + 1 > 1024) {
      fields.push({ name: fields.length ? `${title} (cont.)` : title, value: cur });
      cur = '';
    }
    cur += (cur ? '\n' : '') + line;
  }
  if (cur || !fields.length) fields.push({ name: fields.length ? `${title} (cont.)` : title, value: cur || '—' });
  return fields;
}

// Save on a kill that's already logged (a second Save, the same kill posted
// again, or a typed list that got there first): nothing new is saved, and the
// message shows the record as it is on the website -- attendees, loot and its
// ➕ ➖ 🎁 buttons -- rather than just saying so.
async function alreadyLogged(sessionId, message, meta, boss) {
  const payload = sessionId ? await recordPayload(sessionId, message, '♻️ already logged -- nothing new saved', { authorId: meta.authorId }).catch(() => null) : null;
  if (payload) return { type: 7, data: payload };
  return {
    type: 7,
    data: {
      embeds: [{ color: 0x95a5a6, description: `This **${escapeMarkdown(boss)}** kill is already logged on the website -- nothing new was saved. Fix it on the [Caves page](${SITE_BASE_URL}/#/caves) if needed.` }],
      components: [],
    },
  };
}

async function saveReview(interaction) {
  const message = interaction.message;
  const meta = reviewMeta(message);
  const { boss, date, killedAt, postedAt } = reviewFacts(message);
  if (!meta || !boss || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return ephemeral('This review is missing its boss or date -- post the screenshots again.');
  const picked = pickedIn(message);
  if (!picked.length) return ephemeral('Tick at least one attendee first (or press Cancel).');

  await ensureSchema();
  const { rows: members } = await sql`SELECT id, name FROM members WHERE id = ANY(${picked})`;
  if (!members.length) return ephemeral('None of the ticked members exist anymore -- post the screenshots again.');
  const attendees = members.map((m) => m.id);

  // The same kill already logged from another post (the screenshots posted
  // again, or a typed list for it): same boss, Time of Death within 10
  // minutes. Only when the kill time is known -- otherwise there's nothing
  // to tell two kills on one day apart.
  if (killedAt) {
    const { rows: sameKill } = await sql`
      SELECT id, date FROM cave_sessions
      WHERE run = ${boss} AND killed_at IS NOT NULL
        AND ABS(EXTRACT(EPOCH FROM (killed_at - ${killedAt}::timestamptz))) <= 600
      LIMIT 1
    `;
    if (sameKill.length) {
      setMark(meta.channelId, meta.messageId, MARK_SAVED).catch(() => {});
      return alreadyLogged(sameKill[0].id, message, meta, boss);
    }
  }

  // Same records the typed-list sync makes: a new cave session, then the
  // post's id in cave_attendance_logged_messages so neither this nor the
  // typed-list sync can ever log the same post twice. If the post is
  // already logged (a double Save, or someone typed names into it and the
  // sync got there first), the new session is undone.
  const sessionId = crypto.randomUUID();
  await sql`
    INSERT INTO cave_sessions (id, date, run, attendees, killed_at, notes, record_channel_id, record_message_id)
    VALUES (${sessionId}, ${date}, ${boss}, ${JSON.stringify(attendees)}, ${killedAt}, 'Logged from Discord screenshots (OCR)',
      ${interaction.channel_id || meta.channelId || null}, ${message?.id || null})
  `;
  const { rows: claimed } = await sql`
    INSERT INTO cave_attendance_logged_messages (message_id, edited_at, session_id)
    VALUES (${meta.messageId}, NULL, ${sessionId})
    ON CONFLICT (message_id) DO NOTHING
    RETURNING message_id
  `;
  if (!claimed.length) {
    await sql`DELETE FROM cave_sessions WHERE id = ${sessionId}`;
    const { rows: [logged] } = await sql`SELECT session_id FROM cave_attendance_logged_messages WHERE message_id = ${meta.messageId}`;
    return alreadyLogged(logged?.session_id, message, meta, boss);
  }

  // The loot list's items, one record per item with its total -- the same
  // shape the Caves page's "add loot" makes.
  const loot = lootIn(message);
  const noteFor = (item) =>
    item.unknown
      ? 'From the loot list screenshot (OCR) -- name not recognized, saved as read: please check it'
      : item.guess
        ? 'From the loot list screenshot (OCR) -- best guess for a cut-off name: please check it'
        : 'From the loot list screenshot (OCR)';
  await Promise.all(loot.map((item) => sql`
    INSERT INTO cave_records (id, session_id, item, quantity, notes)
    VALUES (${crypto.randomUUID()}, ${sessionId}, ${item.name}, ${item.quantity}, ${noteFor(item)})
  `));

  const presser = discordUserName(interaction);
  const names = members.map((m) => m.name).sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));

  // The kill on Boss Timers too (as the boss-kill poll does for typed
  // posts): a history row, and the timer moved to it -- never back past a
  // newer kill (lib/bossKillTime.js). Only with a known kill time (the loot list's, or a typed
  // "Time of Death:"). Without one, the post time -- but only when the post
  // comes after the boss's predicted spawn (a boss can't be killed before it
  // spawns, so an old kill posted late never moves the timer). In the
  // background: the button must be answered within 3 seconds.
  if (killedAt || postedAt) (async () => {
    try {
      let at = killedAt;
      const { rows: timers } = await sql`SELECT id, name, last_killed_at, interval_minutes FROM boss_timers WHERE LOWER(name) = LOWER(${boss})`;
      const timer = timers[0];
      if (timer && !at) {
        const spawnMs = timer.last_killed_at && timer.interval_minutes
          ? new Date(timer.last_killed_at).getTime() + timer.interval_minutes * 60000 - 3 * 60000 : null;
        if (spawnMs && new Date(postedAt).getTime() < spawnMs) return;
        at = postedAt;
      }
      if (timer) {
        await sql`
          INSERT INTO boss_kill_history (id, boss_id, boss_name, killed_at, source, discord_author, message_id)
          VALUES (${crypto.randomUUID()}, ${timer.id}, ${timer.name}, ${at}, 'discord', ${presser}, ${meta.messageId})
        `;
        await moveTimerToKill(timer.id, at, meta.messageId);
      }
    } catch (err) {
      console.error('cave OCR save: boss timer update failed', err);
    }
  })();
  // Also in the background (see above).
  sql`
    INSERT INTO activity_log (id, user_id, username, role, action, entity_type, entity_id, description, after_data)
    VALUES (${crypto.randomUUID()}, NULL, ${`${presser} (Discord)`}, 'discord', 'create', 'cave_session', ${sessionId},
      ${`Logged ${boss} (${date}) from Discord screenshots — ${names.length} attendee(s)${loot.length ? `, ${loot.length} loot item(s)` : ''}`},
      ${JSON.stringify({ boss, date, attendees: names, loot })})
  `.catch((err) => console.error('cave OCR save: activity log failed', err));
  // Not awaited: swapping reactions is several Discord calls, and the
  // button must be answered within 3 seconds.
  setMark(meta.channelId, meta.messageId, MARK_SAVED).catch((err) => console.error('cave OCR save: mark failed', err.message));

  const fields = [
    { name: 'Boss', value: escapeMarkdown(boss), inline: true },
    ...whenFields(date, killedAt, postedAt),
    ...chunkFields(`Attendees (${names.length})`, names.map((n, i) => `${i + 1}. ${escapeMarkdown(n)}`)),
    ...(loot.length ? chunkFields(`Loots (${loot.reduce((n, i) => n + i.quantity, 0)})`, loot.map((i) => `${escapeMarkdown(i.name)} ×${i.quantity}${i.unknown ? ' ❓' : i.guess ? ' ⚠️' : ''}`)) : []),
  ].slice(0, 25);
  // The post's screenshots stay on the record (they're uploaded with the
  // Review, so they outlive the original post).
  const shots = postScreenshots(message);
  return {
    type: 7,
    data: {
      embeds: screenshotEmbeds({
        color: 0x2ecc71,
        author: { name: `✅ Logged Successfully · ${boss}` },
        fields,
        footer: { text: `saved by ${presser} · ${RECORD_FOOTER}` },
      }, shots.map((s) => s.filename)),
      attachments: shots.map((s) => ({ id: s.id })),
      components: [recordButtons(sessionId, meta.authorId)],
    },
  };
}

// ─── Buttons on a saved record ──────────────────────────────────────────
// Every "✅ Logged Successfully" record (screenshot Save here, typed list in
// lib/app.js) carries ➕ Add member, ➖ Remove and 🎁 Loot. They change the
// saved cave session itself, then redraw the record from the database, so
// what Discord shows is what the website has. The session id and the
// poster ride in each button's id; only the poster or an admin can use
// them (same rule as the Review).
//   ➕  form: a name, or part of it -> one match is added at once, several
//       come back as a dropdown (only you see it) to tick who was there
//   ➖  a dropdown of the attendees (only you see it): tick who wasn't there
//   🎁  form: item name and quantity -> one loot record on the session
const REC_PREFIX = 'caveocr:rec:';
const REC_ADD = `${REC_PREFIX}add:`; // + sessionId:authorId
const REC_ADD_FORM = `${REC_PREFIX}addf:`; // + sessionId:authorId
const REC_ADD_PICK = `${REC_PREFIX}addp:`; // + sessionId:recordMessageId
const REC_RM = `${REC_PREFIX}rm:`; // + sessionId:authorId
const REC_RM_PICK = `${REC_PREFIX}rmp:`; // + sessionId:recordMessageId:index
const REC_LOOT = `${REC_PREFIX}loot:`; // + sessionId:authorId
const REC_LOOT_FORM = `${REC_PREFIX}lootf:`; // + sessionId:authorId

function recordButtons(sessionId, authorId) {
  const ids = `${sessionId}:${authorId || ''}`;
  return { type: 1, components: [
    { type: 2, style: 2, custom_id: `${REC_ADD}${ids}`, label: '➕ Add member' },
    { type: 2, style: 2, custom_id: `${REC_RM}${ids}`, label: '➖ Remove' },
    { type: 2, style: 2, custom_id: `${REC_LOOT}${ids}`, label: '🎁 Loot' },
  ] };
}

const RECORD_FOOTER = "fix names on the website's Caves page";

// The record message, redrawn from the saved session. `note` ("➕ by X")
// is added to the footer, once. `authorId`: the poster, for a record that
// isn't posted yet (an existing one carries it in its buttons).
async function recordPayload(sessionId, message, note = null, { authorId = '' } = {}) {
  const { rows: sessions } = await sql`SELECT id, date, run, attendees, killed_at, unrecognized FROM cave_sessions WHERE id = ${sessionId}`;
  const s = sessions[0];
  if (!s) return null;
  const ids = Array.isArray(s.attendees) ? s.attendees : JSON.parse(s.attendees || '[]');
  const [{ rows: members }, { rows: loot }] = await Promise.all([
    sql`SELECT id, name, alias FROM members WHERE id = ANY(${ids})`,
    sql`SELECT item, SUM(quantity)::float AS quantity, MIN(created_at) AS first FROM cave_records WHERE session_id = ${sessionId} GROUP BY item ORDER BY first, item`,
  ]);
  const names = members.map((m) => m.name).sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
  // Typed names that matched no member -- minus any that match someone added
  // since (➕, the website, a rescan).
  const typedUnknown = Array.isArray(s.unrecognized) ? s.unrecognized : JSON.parse(s.unrecognized || '[]');
  const unknown = typedUnknown.filter((t) => !matchMemberForToken(t, members));
  const date = s.date instanceof Date ? s.date.toISOString().slice(0, 10) : String(s.date).slice(0, 10);
  const killedAt = s.killed_at ? new Date(s.killed_at).toISOString() : null;
  const fields = [
    { name: 'Boss', value: escapeMarkdown(s.run), inline: true },
    ...whenFields(date, killedAt, null),
    ...chunkFields(`Attendees (${names.length})`, names.map((n, i) => `${i + 1}. ${escapeMarkdown(n)}`)),
    ...(loot.length ? chunkFields(`Loots (${loot.reduce((n, i) => n + Number(i.quantity), 0)})`, loot.map((i) => `${escapeMarkdown(i.item)} ×${Number(i.quantity)}`)) : []),
    ...(unknown.length ? chunkFields('⚠️ Not recognized', [...unknown.map((t) => `• ${escapeMarkdown(t)}`), '-# add them with ➕ Add member or on the website']) : []),
  ].slice(0, 25);
  const oldFooter = message?.embeds?.[0]?.author?.name?.startsWith('✅ Logged Successfully') ? message.embeds[0].footer?.text || '' : '';
  const parts = (oldFooter || RECORD_FOOTER).split(' · ').filter(Boolean);
  if (note && !parts.includes(note)) parts.push(note);
  const shots = postScreenshots(message);
  return {
    content: '',
    embeds: screenshotEmbeds({
      color: 0x2ecc71,
      author: { name: `✅ Logged Successfully · ${s.run}` },
      fields,
      footer: { text: parts.join(' · ').slice(0, 2048) },
    }, shots.map((x) => x.filename)),
    attachments: shots.map((x) => ({ id: x.id })),
    components: [recordButtons(s.id, recordAuthorOf(message) || authorId)],
  };
}

// Remembers where a kill's record is, so later changes can redraw it.
async function setRecordMessage(sessionId, channelId, messageId) {
  await sql`UPDATE cave_sessions SET record_channel_id = ${channelId}, record_message_id = ${messageId} WHERE id = ${sessionId}`;
}

// Redraws a kill's record after a change made elsewhere (the website, a
// rescan). Nothing to do when the record isn't known. If it can't be done
// here (no working bot token on this PC), the record is marked stale and the
// bot host redraws it within a minute (redrawStaleRecords). Never throws.
async function refreshRecord(sessionId, note = null) {
  let r;
  try {
    ({ rows: [r] } = await sql`SELECT record_channel_id, record_message_id FROM cave_sessions WHERE id = ${sessionId}`);
    if (!r?.record_channel_id || !r.record_message_id) return false;
    if (!process.env.DISCORD_BOT_TOKEN) throw new Error('no bot token');
    await redrawRecord(r.record_channel_id, r.record_message_id, sessionId, note);
    return true;
  } catch (err) {
    console.error('cave record: redraw failed here, left for the host:', err.message);
    if (r?.record_message_id) await sql`UPDATE cave_sessions SET record_stale = true WHERE id = ${sessionId}`.catch(() => {});
    return false;
  }
}

// On the bot host: redraws the records marked stale.
async function redrawStaleRecords() {
  const { rows } = await sql`SELECT id, record_channel_id, record_message_id FROM cave_sessions WHERE record_stale AND record_message_id IS NOT NULL LIMIT 10`;
  let done = 0;
  for (const r of rows) {
    try {
      await redrawRecord(r.record_channel_id, r.record_message_id, r.id, '✏️ edited on the website');
      done++;
    } catch (err) {
      console.error(`cave record ${r.id}: stale redraw failed:`, err.message);
      if (!/\((404|403)\)/.test(err.message)) continue; // try again next time
    }
    await sql`UPDATE cave_sessions SET record_stale = false WHERE id = ${r.id}`;
  }
  return done;
}

// The poster's id, from the record's own buttons.
function recordAuthorOf(message) {
  for (const row of message?.components || []) {
    for (const c of row.components || []) {
      const id = String(c.custom_id || '');
      if (id.startsWith(REC_ADD)) return id.slice(REC_ADD.length).split(':')[1] || '';
    }
  }
  return '';
}

async function sessionAttendees(sessionId) {
  const { rows } = await sql`SELECT attendees FROM cave_sessions WHERE id = ${sessionId}`;
  if (!rows.length) return null;
  const a = rows[0].attendees;
  return Array.isArray(a) ? a : JSON.parse(a || '[]');
}

async function setSessionAttendees(sessionId, ids) {
  await sql`UPDATE cave_sessions SET attendees = ${JSON.stringify(ids)} WHERE id = ${sessionId}`;
}

function logRecordChange(interaction, sessionId, description) {
  sql`
    INSERT INTO activity_log (id, user_id, username, role, action, entity_type, entity_id, description)
    VALUES (${crypto.randomUUID()}, NULL, ${`${discordUserName(interaction)} (Discord)`}, 'discord', 'update', 'cave_session', ${sessionId}, ${description})
  `.catch((err) => console.error('cave record: activity log failed', err));
}

// Redraws the record message from a dropdown that only the presser sees
// (its own message is that dropdown, not the record).
async function redrawRecord(channelId, recordMessageId, sessionId, note) {
  const record = await discordApi(`/channels/${channelId}/messages/${recordMessageId}`);
  const payload = await recordPayload(sessionId, record, note);
  if (payload) await discordApi(`/channels/${channelId}/messages/${recordMessageId}`, { method: 'PATCH', body: payload });
}

const GONE = 'This kill is no longer on the website (it was deleted) -- nothing to change.';

// Item names the loot form understands: the catalog plus anything already
// logged as cave loot.
async function findLootItem(typed) {
  const q = typed.trim().toLowerCase();
  const { rows } = await sql`SELECT name FROM item_categories UNION SELECT DISTINCT item AS name FROM cave_records`;
  const exact = rows.find((r) => r.name.toLowerCase() === q);
  if (exact) return { name: exact.name, known: true };
  const part = rows.filter((r) => r.name.toLowerCase().includes(q));
  if (part.length === 1) return { name: part[0].name, known: true };
  return { name: typed.trim(), known: false, options: part.slice(0, 5).map((r) => r.name) };
}

async function handleRecordInteraction(interaction) {
  const cid = String(interaction.data?.custom_id || '');
  const channelId = interaction.channel_id;
  const who = discordUserName(interaction);
  const [kind, sessionId, extra, index] = cid.slice(REC_PREFIX.length).split(':');

  // Buttons and forms on the record: poster or admin only.
  if (['add', 'addf', 'rm', 'loot', 'lootf'].includes(kind) && !mayUseReview(interaction, { authorId: extra })) {
    return ephemeral('Only whoever posted this kill, or an admin, can change this record.');
  }
  await ensureSchema();

  if (kind === 'add') {
    return { type: 9, data: {
      custom_id: `${REC_ADD_FORM}${sessionId}:${extra}`,
      title: 'Add a member to this kill',
      components: [{ type: 1, components: [{ type: 4, custom_id: 'q', style: 1, required: true, min_length: 1, max_length: 40, label: 'Name, or part of it', placeholder: 'e.g. jen' }] }],
    } };
  }
  if (kind === 'addf') {
    const q = String(interaction.data.components?.[0]?.components?.[0]?.value || '').trim();
    const current = await sessionAttendees(sessionId);
    if (!current) return ephemeral(GONE);
    const found = (await searchMembers(q)).filter((m) => !current.includes(m.id));
    if (!found.length) return ephemeral(`No member name has "${q}" (or they're already on this kill). Try fewer letters.`);
    if (found.length === 1) {
      await setSessionAttendees(sessionId, [...current, found[0].id]);
      logRecordChange(interaction, sessionId, `Added ${found[0].name} to a cave kill from Discord`);
      const payload = await recordPayload(sessionId, interaction.message, `➕ by ${who}`);
      return { type: 7, data: payload };
    }
    return { type: 4, data: { flags: 64, content: `Several members match "${q}" -- tick who was there:`, components: [{ type: 1, components: [{
      type: 3,
      custom_id: `${REC_ADD_PICK}${sessionId}:${interaction.message.id}`,
      placeholder: 'Tick who was there',
      min_values: 1,
      max_values: found.length,
      options: found.map((m) => ({ label: m.name.slice(0, 100), value: m.id })),
    }] }] } };
  }
  if (kind === 'addp') {
    const current = await sessionAttendees(sessionId);
    if (!current) return { type: 7, data: { content: GONE, components: [] } };
    const add = (interaction.data.values || []).filter((id) => !current.includes(id));
    if (add.length) {
      await setSessionAttendees(sessionId, [...current, ...add]);
      const { rows } = await sql`SELECT name FROM members WHERE id = ANY(${add})`;
      logRecordChange(interaction, sessionId, `Added ${rows.map((r) => r.name).join(', ')} to a cave kill from Discord`);
      await redrawRecord(channelId, extra, sessionId, `➕ by ${who}`);
    }
    return { type: 7, data: { content: add.length ? `➕ Added ${add.length} -- the record above is updated.` : 'They were already on this kill.', components: [] } };
  }
  if (kind === 'rm') {
    const current = await sessionAttendees(sessionId);
    if (!current) return ephemeral(GONE);
    const { rows: members } = await sql`SELECT id, name FROM members WHERE id = ANY(${current})`;
    members.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
    if (!members.length) return ephemeral('Nobody is on this kill yet.');
    const rows = [];
    for (let i = 0; i < members.length && rows.length < 5; i += OPTIONS_PER_SELECT) {
      const chunk = members.slice(i, i + OPTIONS_PER_SELECT);
      rows.push({ type: 1, components: [{
        type: 3,
        custom_id: `${REC_RM_PICK}${sessionId}:${interaction.message.id}:${rows.length}`,
        placeholder: "Tick who wasn't there",
        min_values: 1,
        max_values: chunk.length,
        options: chunk.map((m) => ({ label: m.name.slice(0, 100), value: m.id })),
      }] });
    }
    return { type: 4, data: { flags: 64, content: "Remove from this kill -- tick who wasn't there:", components: rows } };
  }
  if (kind === 'rmp') {
    const current = await sessionAttendees(sessionId);
    if (!current) return { type: 7, data: { content: GONE, components: [] } };
    const drop = (interaction.data.values || []).filter((id) => current.includes(id));
    if (drop.length) {
      await setSessionAttendees(sessionId, current.filter((id) => !drop.includes(id)));
      const { rows } = await sql`SELECT name FROM members WHERE id = ANY(${drop})`;
      logRecordChange(interaction, sessionId, `Removed ${rows.map((r) => r.name).join(', ')} from a cave kill from Discord`);
      await redrawRecord(channelId, extra, sessionId, `➖ by ${who}`);
    }
    return { type: 7, data: { content: drop.length ? `➖ Removed ${drop.length} -- the record above is updated.` : 'Already removed.', components: [] } };
  }
  if (kind === 'loot') {
    return { type: 9, data: {
      custom_id: `${REC_LOOT_FORM}${sessionId}:${extra}`,
      title: 'Add loot to this kill',
      components: [
        { type: 1, components: [{ type: 4, custom_id: 'item', style: 1, required: true, min_length: 2, max_length: 80, label: 'Item name', placeholder: 'e.g. Frozen Tear' }] },
        { type: 1, components: [{ type: 4, custom_id: 'qty', style: 1, required: false, max_length: 4, label: 'How many', placeholder: '1', value: '1' }] },
      ],
    } };
  }
  if (kind === 'lootf') {
    const inputs = Object.fromEntries((interaction.data.components || []).flatMap((r) => r.components || []).map((c) => [c.custom_id, String(c.value || '').trim()]));
    const qty = inputs.qty ? Number(inputs.qty) : 1;
    if (!Number.isInteger(qty) || qty < 1 || qty > 9999) return ephemeral(`"${inputs.qty}" isn't a quantity -- type a whole number like 1 or 3.`);
    if (!(await sessionAttendees(sessionId))) return ephemeral(GONE);
    const item = await findLootItem(inputs.item || '');
    if (!item.known && item.options?.length) {
      return ephemeral(`Several items have "${inputs.item}": ${item.options.join(', ')}${item.options.length === 5 ? ', ...' : ''}. Press 🎁 Loot again with the full name.`);
    }
    await sql`
      INSERT INTO cave_records (id, session_id, item, quantity, notes)
      VALUES (${crypto.randomUUID()}, ${sessionId}, ${item.name}, ${qty}, ${item.known ? `Added from Discord by ${who}` : `Added from Discord by ${who} -- name not on the item list, saved as typed: please check it`})
    `;
    logRecordChange(interaction, sessionId, `Added loot ${item.name} ×${qty} to a cave kill from Discord`);
    const payload = await recordPayload(sessionId, interaction.message, `🎁 by ${who}`);
    return { type: 7, data: payload };
  }
  return { type: 6 };
}

function isCaveOcrInteraction(interaction) {
  return (interaction.type === 3 || interaction.type === 5) && String(interaction.data?.custom_id || '').startsWith(PREFIX);
}

async function handleCaveOcrInteraction(interaction) {
  const cid = String(interaction.data?.custom_id || '');
  if (cid.startsWith(REC_PREFIX)) return handleRecordInteraction(interaction);
  const message = interaction.message;
  const meta = reviewMeta(message);
  if (!mayUseReview(interaction, meta)) {
    return ephemeral('Only whoever posted these screenshots, or an admin, can use this review.');
  }
  if (cid.startsWith(PICK_PREFIX)) {
    return { type: 7, data: updatedReview(message, { changed: { id: cid, values: interaction.data.values || [] } }) };
  }
  if (cid === ADD_ID) {
    return {
      type: 9,
      data: {
        custom_id: ADD_FORM_ID,
        title: 'Find who was missed',
        components: [{ type: 1, components: [{ type: 4, custom_id: 'q', style: 1, required: true, min_length: 1, max_length: 40, label: 'Name, or part of it', placeholder: 'e.g. jen' }] }],
      },
    };
  }
  if (cid === ADD_FORM_ID) {
    const q = String(interaction.data.components?.[0]?.components?.[0]?.value || '').trim();
    const row = await reviewSearchRow(message, q);
    if (!row) return ephemeral(`No member name has "${q}" (or they're already listed). Try fewer letters.`);
    return { type: 7, data: updatedReview(message, { searchRow: row }) };
  }
  if (cid === CANCEL_ID) {
    if (meta) setMark(meta.channelId, meta.messageId, MARK_FAILED).catch(() => {});
    return { type: 7, data: { embeds: [{ color: 0x95a5a6, description: `✖️ Cancelled by ${escapeMarkdown(discordUserName(interaction))} -- nothing was saved.` }], attachments: [], components: [] } };
  }
  if (cid.startsWith(SAVE_PREFIX)) return saveReview(interaction);
  return { type: 6 };
}

module.exports = {
  MARK_READING,
  MARK_REVIEW,
  MARK_SAVED,
  MARK_FAILED,
  discordApi,
  discordUpload,
  screenshotEmbeds,
  postScreenshots,
  setMark,
  buildReviewMessage,
  escapeMarkdown,
  isCaveOcrInteraction,
  recordButtons,
  recordPayload,
  redrawRecord,
  refreshRecord,
  redrawStaleRecords,
  setRecordMessage,
  handleCaveOcrInteraction,
  // exported for tests
  pickedIn,
  lootIn,
  reviewMeta,
  reviewFacts,
  updatedReview,
};
