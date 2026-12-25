// Copied from the Sovereign app (lib/gameText.js); Korean and Japanese are
// Capital additions.
// Text from a game set to another language than English: Thai ('th') or
// Traditional Chinese ('zh'), Korean ('ko') or Japanese ('ja'). Loot lists, item and boss names. Shared by the
// loot reader (lootOcr.js), the item matcher (lootMatch.js) and boss lookup
// (bosses.js). Player names are never translated -- only matched as written.

const THAI = /[฀-๿]/;
const HAN = /\p{Script=Han}/u;
const hasThai = (s) => THAI.test(String(s || ''));
const hasHan = (s) => HAN.test(String(s || ''));

// Thai text reduced to what OCR reads reliably, for comparing: tone marks
// and the other small marks above letters go (OCR swaps or drops them:
// "จู่" read "จู๋", "ชิ้น" read "ชิน", "น้ำ" read "นํา"), the vowel ำ becomes
// า (OCR splits it into ํ + า), and everything that isn't a Thai letter
// (spaces, Latin, digits, symbols) goes.
function thaiKey(s) {
  return String(s || '')
    .normalize('NFC')
    .replace(/ำ/g, 'า')
    .replace(/[็-๎]/g, '')
    .replace(/[^ก-ๆ]/g, '');
}

// Chinese text for comparing: its Han characters only (spaces, Latin,
// digits, symbols and the 卍-style decorations around names go -- 卍 is
// a Han character, but never part of an item or boss name).
function hanKey(s) {
  return [...String(s || '').normalize('NFKC')].filter((c) => HAN.test(c) && c !== '卍').join('');
}

// Korean: its syllables only. Japanese: kana and Han characters, with the long
// vowel mark (ー, which OCR also reads as a dash) left out.
const HANGUL = /[가-힣]/g;
const KANA = /[ぁ-ゖァ-ヺ]/g;
const hangulKey = (s) => (String(s || '').normalize('NFC').match(HANGUL) || []).join('');
const japaneseKey = (s) => [...String(s || '').normalize('NFKC')].filter((c) => (HAN.test(c) && c !== '卍') || /[ぁ-ゖァ-ヺ]/.test(c)).join('');

// Which language a piece of text is in: the script with the most letters
// ('th', 'zh', 'ko', 'ja'), or null for Latin (English) -- so a stray Han or Thai mark
// in English OCR text doesn't make it foreign.
function textLang(s) {
  const t = String(s || '');
  const thai = (t.match(/[ก-ฮ]/g) || []).length;
  const han = hanKey(t).length;
  const latin = (t.match(/[A-Za-z]/g) || []).length;
  const hangul = hangulKey(t).length;
  const kana = (t.match(KANA) || []).length;
  if (hangul >= 2 && hangul >= han && hangul * 2 >= latin) return 'ko';
  if (kana >= 1 && kana + han >= 3 && (kana + han) * 2 >= latin) return 'ja';
  if (thai >= 2 && thai >= han && thai >= latin) return 'th';
  if (han >= 2 && han > thai && han * 2 >= latin) return 'zh';
  return null;
}
const KEYS = { th: thaiKey, zh: hanKey, ko: hangulKey, ja: japaneseKey };
const keyFor = (lang) => KEYS[lang] || null;

// Edit distance between `fragment` and the best-matching stretch of `text`
// -- skipping the start or end of `text` is free (names get cut off, and a
// boss name sits inside a longer cell).
function substringDistance(fragment, text) {
  const f = [...fragment], n = [...text];
  let prev = new Array(n.length + 1).fill(0);
  for (let i = 1; i <= f.length; i++) {
    const cur = [i];
    for (let j = 1; j <= n.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (f[i - 1] === n[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return Math.min(...prev);
}

module.exports = { hasThai, hasHan, thaiKey, hanKey, hangulKey, japaneseKey, textLang, keyFor, substringDistance };
