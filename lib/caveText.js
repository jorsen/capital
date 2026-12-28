// Pure text helpers for cave attendance: finding the boss name, Time of
// Death and date in a #cave-attendance post, and matching typed names to
// members. Shared by the website (lib/app.js, typed-list sync) and the PC
// bot (discord-bot/, screenshot OCR) -- no database, no Express.
const { findTypedGameBoss } = require('./bosses');

// Matches a loot session's free-text "run" field to one of the named boss
// timers even when it's not the complete name (e.g. run "Corrupted Guild
// Dungeon" against boss name "Corrupted") by checking substring containment
// in either direction, then by the boss's own name alone (see
// matchBossByLastWord) when the title in front of it is wrong.
function matchBossByRunName(run, bosses) {
  const normalizedRun = (run || '').trim().toLowerCase();
  if (!normalizedRun) return null;
  return (
    bosses.find((b) => {
      const name = b.name.trim().toLowerCase();
      return !!name && (normalizedRun.includes(name) || name.includes(normalizedRun));
    }) || matchBossByLastWord(normalizedRun, bosses)
  );
}

// Boss names are a title plus the boss's actual name ("Corrupted
// Gatphillian"), and people often get the title wrong ("frenzied
// gatphillian") or write only the name -- so this finds the one boss named
// by a single word of its name in the text:
//   1. its last word ("Gatphillian"), as before;
//   2. else any word of 4+ letters that's in no other boss's name -- the
//      name isn't always last: "Dardaloca of fear" is posted as "Dardaloca".
// Returns null when that's ambiguous rather than guessing between bosses.
// Then the boss typed in the game's other languages (Thai, Chinese, Korean,
// Japanese: lib/bosses.js findTypedGameBoss) -- members post in their own.
function matchBossByLastWord(text, bosses) {
  const byWord = matchBossByEnglishWord(text, bosses);
  if (byWord !== undefined) return byWord;
  const name = findTypedGameBoss(text, bosses.map((b) => b.name));
  return name ? bosses.find((b) => b.name === name) || null : null;
}

// undefined: no English word of any boss in the text (try other languages);
// null: ambiguous.
function matchBossByEnglishWord(text, bosses) {
  const has = (word) => new RegExp(`\\b${escapeRegex(word)}\\b`, 'i').test(text || '');
  const wordsOf = (b) => b.name.trim().toLowerCase().split(/\s+/);
  const byLast = bosses.filter((b) => {
    const words = wordsOf(b);
    return words.length > 1 && has(words[words.length - 1]);
  });
  if (byLast.length) return byLast.length === 1 ? byLast[0] : null;
  const count = new Map();
  for (const b of bosses) for (const w of new Set(wordsOf(b))) count.set(w, (count.get(w) || 0) + 1);
  const byWord = bosses.filter((b) => {
    const words = wordsOf(b);
    return words.length > 1 && words.some((w) => w.length >= 4 && count.get(w) === 1 && has(w));
  });
  if (byWord.length > 1) return null;
  return byWord.length === 1 ? byWord[0] : undefined;
}

// Guild operates on Philippines time — fixed UTC+8, no DST — so converting a
// wall-clock time written in chat to a UTC instant is plain arithmetic below.
const BOSS_CHAT_TIMEZONE_OFFSET_MINUTES = 8 * 60;

// Parses an explicit kill-confirmation message like:
//   Boss: Hotura
//   Time of Death: 8:35pm
// into { bossName, killedAt } — preferred over the message's own post
// timestamp (used as a fallback elsewhere) since that can lag the real kill
// by however long it took someone to type up attendance afterward. Assumes
// one Boss:/Time of Death: pair per message. Tolerates a missing colon
// ("Time of Death 3:21 AM") and a missing am/pm ("Time of Death: 3:21") --
// when am/pm isn't stated, picks whichever reading lands closest to the
// message's own post time, since a kill confirmation is normally typed up
// within minutes to a couple hours of the actual kill, never across a full
// 12-hour gap in the other direction.
function parseTimeOfDeathMessage(content, postedAt) {
  const bossMatch = /Boss:\s*(.+)/i.exec(content || '');
  const timeMatch = /Time of Death\s*:?\s*(\d{1,2}):(\d{2})\s*(am|pm)?/i.exec(content || '');
  if (!bossMatch || !timeMatch) return null;

  const hour12 = Number(timeMatch[1]) % 12;
  const minute = Number(timeMatch[2]);
  if (Number.isNaN(hour12) || Number.isNaN(minute)) return null;

  const posted = new Date(postedAt);
  // Calendar date the message was posted on, read in the guild's local timezone.
  const localPosted = new Date(posted.getTime() + BOSS_CHAT_TIMEZONE_OFFSET_MINUTES * 60000);

  // A stated time more than 2 hours after the post almost certainly means it
  // refers to the previous day (e.g. posted just after midnight about an
  // 11:58pm kill), not a kill claimed before it happened.
  function candidateForHour(hour) {
    let ms =
      Date.UTC(localPosted.getUTCFullYear(), localPosted.getUTCMonth(), localPosted.getUTCDate(), hour, minute) -
      BOSS_CHAT_TIMEZONE_OFFSET_MINUTES * 60000;
    if (ms - posted.getTime() > 2 * 60 * 60 * 1000) ms -= 24 * 60 * 60 * 1000;
    return ms;
  }

  let candidateMs;
  if (timeMatch[3]) {
    candidateMs = candidateForHour(/pm/i.test(timeMatch[3]) ? hour12 + 12 : hour12);
  } else {
    const amMs = candidateForHour(hour12);
    const pmMs = candidateForHour(hour12 + 12);
    candidateMs = Math.abs(amMs - posted.getTime()) <= Math.abs(pmMs - posted.getTime()) ? amMs : pmMs;
  }

  return { bossName: bossMatch[1].trim(), killedAt: new Date(candidateMs).toISOString() };
}

// Renders a UTC instant back into the guild's own local wall-clock time
// (e.g. "7:40 PM"), for echoing a parsed Time of Death back in confirmation
// text in the same terms the person who posted it used.
function formatPhTime(isoString) {
  const local = new Date(new Date(isoString).getTime() + BOSS_CHAT_TIMEZONE_OFFSET_MINUTES * 60000);
  let hour = local.getUTCHours();
  const minute = local.getUTCMinutes();
  const ampm = hour >= 12 ? 'PM' : 'AM';
  hour = hour % 12 || 12;
  return `${hour}:${String(minute).padStart(2, '0')} ${ampm}`;
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Loose normalization for matching a Discord-typed name against a roster
// name/alias: strips punctuation, folds common leetspeak digit substitutions,
// and collapses stretched-out letters (jejemon-style "heeeey") so minor
// typos and shortcuts still line up.
function normalizeNameToken(raw) {
  return (raw || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^a-z0-9À-ɏ぀-ヿ一-鿿]/g, '')
    .replace(/0/g, 'o')
    .replace(/1/g, 'i')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5/g, 's')
    .replace(/7/g, 't')
    .replace(/(.)\1{2,}/g, '$1$1');
}

function levenshteinDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

// A member's IGN often carries a guild-tag prefix ("CAP | Name") that
// wouldn't appear in casual Discord chat, so the tag-stripped tail is
// matched as its own candidate alongside the full name and alias.
function nameMatchCandidates(member) {
  const variants = new Set();
  const addVariant = (raw) => {
    const norm = normalizeNameToken(raw);
    if (norm) variants.add(norm);
  };
  addVariant(member.name);
  if (member.alias) addVariant(member.alias);
  const parts = (member.name || '').split('|').map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) addVariant(parts[parts.length - 1]);
  return Array.from(variants);
}

// Matches one typed token against the roster — exact normalized match wins
// outright; otherwise the first substring or close-typo match found is used.
// Ambiguous/no matches surface as unmatched in the sync report for a human
// to resolve, rather than guessing further.
function matchMemberForToken(token, members) {
  const normToken = normalizeNameToken(token);
  if (!normToken) return null;

  let fallback = null;
  for (const member of members) {
    for (const candidate of nameMatchCandidates(member)) {
      if (candidate === normToken) return { member, quality: 'exact' };
      if (!fallback && (candidate.includes(normToken) || normToken.includes(candidate))) {
        fallback = { member, quality: 'substring' };
        continue;
      }
      if (!fallback) {
        const dist = levenshteinDistance(candidate, normToken);
        const threshold = Math.max(1, Math.floor(Math.min(candidate.length, normToken.length) / 3));
        if (dist <= threshold) fallback = { member, quality: 'fuzzy' };
      }
    }
  }
  return fallback;
}

const MONTH_NAME_DATE_RE =
  /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{4})?\b/i;
const NUMERIC_DATE_RE = /\b\d{4}-\d{1,2}-\d{1,2}\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/;
const MONTH_NUM = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

// Pulls candidate attendee names out of a message, discarding whole header
// lines rather than just the matched substring — attendance messages tend
// to pack the boss name, date, session label ("C1"), a "Boss:"/"Time of
// Death:" line, or a "+N" caveat note all on lines of their own, and any of
// those left half-stripped would otherwise surface as a bogus "unmatched
// name". Handles numbered/bulleted lists, plain line-per-name, and
// comma-separated names on one line.
function extractNameTokens(content, bossName) {
  const bossRe = bossName ? new RegExp(`\\b${escapeRegex(bossName)}\\b`, 'i') : null;
  // A line that is just part of the boss's name -- "Tigdal" for Frenzied
  // Tigdal, as posts usually start -- is the boss, not an attendee.
  const bossWords = new Set((bossName || '').toLowerCase().split(/\s+/).filter((w) => w.length >= 4 && w !== 'boss'));
  const tokens = [];
  (content || '').split(/\r?\n/).forEach((rawLine) => {
    let line = rawLine.trim();
    if (!line) return;
    if (bossRe && bossRe.test(line)) return;
    if (line.toLowerCase().split(/\s+/).every((w) => bossWords.has(w))) return;
    // The boss typed in another language ("ดัลดาโรก้าแห่งความสยองขวัญ").
    if (bossName && findTypedGameBoss(line, [bossName])) return;
    if (MONTH_NAME_DATE_RE.test(line) || NUMERIC_DATE_RE.test(line)) return;
    if (/^boss\s*:/i.test(line)) return;
    // "Time of death" is a distinctive enough phrase that a leading match
    // alone is safe to exclude even without a colon ("Time of Death 3:21
    // AM") -- unlike "boss" alone, which stays colon-gated since a real IGN
    // could plausibly start with those letters.
    if (/^time of death\b/i.test(line)) return;
    if (/^\+/.test(line)) return;

    line = line.replace(/^\d+[.)\:]\s*/, '').replace(/^[-•*–]\s*/, '').trim();
    if (!line) return;
    line.split(',').forEach((part) => {
      const t = part.trim();
      if (t) tokens.push(t);
    });
  });
  return tokens;
}

// Finds an explicit date (M/D, M/D/YYYY, YYYY-MM-DD, or a spelled-out month
// like "Aug 4 2026") written in the message — falls back to the message's
// own post date (in PH time) when nothing is found, since attendance is
// often typed up after the fact.
function extractDateFromText(content, fallbackYear) {
  const iso = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(content || '');
  if (iso) {
    const [, y, m, d] = iso;
    return { match: iso[0], date: `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}` };
  }
  const slash = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(content || '');
  if (slash) {
    const [, mRaw, dRaw, yRaw] = slash;
    let month = Number(mRaw);
    let day = Number(dRaw);
    // Assumes M/D by default, but a month can never exceed 12 -- if the
    // first number does, this was actually written day-first (e.g. "17/8"
    // for 17 August), so swap rather than silently emitting an impossible
    // date like "2026-17-08". If neither order is valid, there's no real
    // date here at all; fall through to the caller's post-date fallback.
    if (month > 12 && day <= 12) [month, day] = [day, month];
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const y = yRaw ? (yRaw.length === 2 ? `20${yRaw}` : yRaw) : String(fallbackYear);
    return { match: slash[0], date: `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` };
  }
  const monthName = MONTH_NAME_DATE_RE.exec(content || '');
  if (monthName) {
    const [, mon, d, yRaw] = monthName;
    const m = MONTH_NUM[mon.toLowerCase()];
    const y = yRaw || String(fallbackYear);
    return { match: monthName[0], date: `${y}-${String(m).padStart(2, '0')}-${d.padStart(2, '0')}` };
  }
  return null;
}

module.exports = {
  matchBossByRunName,
  matchBossByLastWord,
  BOSS_CHAT_TIMEZONE_OFFSET_MINUTES,
  parseTimeOfDeathMessage,
  formatPhTime,
  escapeRegex,
  normalizeNameToken,
  levenshteinDistance,
  nameMatchCandidates,
  matchMemberForToken,
  extractNameTokens,
  extractDateFromText,
};
