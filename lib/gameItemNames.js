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
};

module.exports = { SAME_ITEM };
