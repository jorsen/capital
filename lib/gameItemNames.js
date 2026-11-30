// Game item name -> the (shorter) name Capital already uses for that same
// item. Used by scripts/seed-nightcrows-items.js (no duplicate items, icons
// on the existing ones) and scripts/fetch-item-grades.js (grades for
// Capital's names).
const SAME_ITEM = {
  'Brilliant Weapon Enhancement Scroll': 'Brilliant Weapon Enhancement',
  'Brilliant Armor Enhancement Scroll': 'Brilliant Armor Enhancement',
  'Brilliant Accessory Enhancement Scroll': 'Brilliant Accessory Enhancement',
  'Pitch-black Weapon Enhancement Scroll': 'Pitch-black Weapon Enhancement',
  'Pitch-black Armor Enhancement Scroll': 'Pitch-black Armor Enhancement',
  'Pitch-black Accessory Enhancement Scroll': 'Pitch-black Accessory Enhancement',
  'Brilliant Weapon Refinement Stone': 'Brilliant Weapon Refinement',
  'Brilliant Armor Refinement Stone': 'Brilliant Armor Refinement',
  'Brilliant Accessory Refinement Stone': 'Brilliant Accessory Refinement',
  'Magical Rune Slate': 'Rune Slate',
  "House of Merowinger's Gaiters": "Merowinger's Gaiters",
  "House of Grimaldi's Wand": "Grimaldi's Wand",
  "Betelgeuse's Veneration": "Betelguese's Veneration",
  // Boss gear: the game's "House of X's ..." is "X's ..." in Capital.
  "House of Burgundy's Helmet": "Burgundy's Helmet",
  "House of Merowinger's Helmet": "Merowinger's Helmet",
  "House of Merowinger's Chest Armor": "Merowinger's Chest Armor",
  "House of Merowinger's Twin Sword": "Merowinger's Twin Sword",
  "House of Merowinger's Shield": "Merowinger's Shield",
  "House of Grimaldi's Staff": "Grimaldi's Staff",
  "House of Grimaldi's Orb": "Grimaldi's Orb",
  "House of Grimaldi's Spellbook": "Grimaldi's Spellbook",
  "House of Alpin's Gaiters": "Alpin's Gaiters",
  "House of Avis' Shoes": "Avis' Shoes",
};

// The name Capital uses for a game item, given the names Capital has
// (lowercased): the map above, then "House of X" -> "X" when Capital has X.
function capitalNameFor(gameName, haveLower) {
  if (SAME_ITEM[gameName]) return SAME_ITEM[gameName];
  const m = /^House of (.+)$/i.exec(gameName);
  if (m && haveLower.has(m[1].toLowerCase())) return m[1];
  return null;
}

module.exports = { SAME_ITEM, capitalNameFor };
