// Hand-picked fixes for names OCR can't read reliably -- usually because
// part of the name is in a script it mangles. Each entry maps the part OCR
// does get right to the member's exact name on Capital's Members page. A
// reading counts when it is the alias or ends with it (aliases shorter than
// 4 characters are ignored by lib/rosterMatch.js).
//
// To add one: 'what OCR reads': 'Exact member name',
const NAME_ALIASES = {};

module.exports = { NAME_ALIASES };
