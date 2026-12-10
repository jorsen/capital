// Renames a member everywhere: the Members list and every record that keeps
// the name as text instead of pointing at the member. Used by the website's
// member edit (PUT /api/members/:id) and Discord's /rename.
//
// Records that point at the member (growth, cave / world-dungeon attendance,
// salaries, item send status...) follow the new name by themselves. These
// keep a copy of the name, so they're rewritten here, in one transaction:
//   full name ("CAP | 자본丶Penelope"):
//     loot_records.recipient_name, cave_salary_fees.name,
//     world_dungeon_salary_fees.name (all with the member's id)
//   in-game name, the part after "|" ("자본丶Penelope"):
//     cave_records.buyer, world_dungeon_records.buyer,
//     crusade_participants.name, crusade_fees.name, crusade_default_fees.name,
//     sovereign_members.name, raffle_winners.member_name
// The activity log is history and keeps the old name.
const { neon } = require('@neondatabase/serverless');
const { sql } = require('./db');

// "CAP | 자본丶Penelope" -> "자본丶Penelope"
const ignOf = (fullName) => String(fullName || '').split('|').pop().trim();

// Its own client: lib/db.js's sql can't run a transaction.
let txClient = null;
const client = () => (txClient = txClient || neon(process.env.DATABASE_URL || process.env.POSTGRES_URL, { fullResults: true }));

/**
 * @param {object} member  the members row as it is now ({ id, name })
 * @param {string} newName the new full name, e.g. "CAP | NewName"
 * @returns {Promise<{ member: object, updated: Record<string, number> }>}
 */
async function renameMember(member, newName) {
  const oldFull = member.name;
  const newFull = String(newName || '').trim();
  const oldIgn = ignOf(oldFull);
  const newIgn = ignOf(newFull);
  const id = member.id;
  const c = client();
  const sameIgn = oldIgn.toLowerCase() === newIgn.toLowerCase();

  const steps = [
    ['members', c`UPDATE members SET name = ${newFull} WHERE id = ${id} RETURNING *`],
    ['loot records', c`UPDATE loot_records SET recipient_name = ${newFull} WHERE recipient_id = ${id}`],
    ['cave salary fees', c`UPDATE cave_salary_fees SET name = CASE WHEN LOWER(name) = LOWER(${oldIgn}) THEN ${newIgn} ELSE ${newFull} END WHERE member_id = ${id}`],
    ['world dungeon salary fees', c`UPDATE world_dungeon_salary_fees SET name = CASE WHEN LOWER(name) = LOWER(${oldIgn}) THEN ${newIgn} ELSE ${newFull} END WHERE member_id = ${id}`],
  ];
  // Text-only names: only when there is an old in-game name to look for
  // (a 1-letter one would match too much).
  if (oldIgn.length >= 2) {
    steps.push(
      ['cave loot buyers', c`UPDATE cave_records SET buyer = CASE WHEN LOWER(buyer) = LOWER(${oldFull}) THEN ${newFull} ELSE ${newIgn} END WHERE LOWER(buyer) IN (LOWER(${oldFull}), LOWER(${oldIgn}))`],
      ['world dungeon loot buyers', c`UPDATE world_dungeon_records SET buyer = CASE WHEN LOWER(buyer) = LOWER(${oldFull}) THEN ${newFull} ELSE ${newIgn} END WHERE LOWER(buyer) IN (LOWER(${oldFull}), LOWER(${oldIgn}))`],
      ['crusade participants', c`UPDATE crusade_participants SET name = ${newIgn} WHERE LOWER(name) = LOWER(${oldIgn})`],
      ['crusade fees', c`UPDATE crusade_fees SET name = ${newIgn} WHERE LOWER(name) = LOWER(${oldIgn})`],
      ['crusade default fees', c`UPDATE crusade_default_fees SET name = ${newIgn} WHERE LOWER(name) = LOWER(${oldIgn})`],
      ['raffle winners', c`UPDATE raffle_winners SET member_name = ${newIgn} WHERE LOWER(member_name) = LOWER(${oldIgn})`],
      // Names are unique there: if the new name already has a row (they
      // joined a crusade under it), the old row goes instead.
      ['sovereign members (merged)', sameIgn
        ? c`SELECT 1 WHERE false`
        : c`DELETE FROM sovereign_members WHERE LOWER(name) = LOWER(${oldIgn}) AND EXISTS (SELECT 1 FROM sovereign_members WHERE LOWER(name) = LOWER(${newIgn}))`],
      ['sovereign members', c`UPDATE sovereign_members SET name = ${newIgn}, updated_at = now() WHERE LOWER(name) = LOWER(${oldIgn})`],
    );
  }

  const results = await c.transaction(steps.map(([, q]) => q));
  const updated = {};
  steps.forEach(([label], i) => {
    if (i > 0 && results[i].rowCount) updated[label] = results[i].rowCount;
  });
  return { member: results[0].rows[0], updated };
}

/** A member with this name, or this in-game name, other than `exceptId`. */
async function nameTaken(newName, exceptId) {
  const ign = ignOf(newName);
  const { rows } = await sql`SELECT id, name FROM members WHERE id <> ${exceptId}`;
  const key = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  return rows.find((m) => key(m.name) === key(newName) || key(ignOf(m.name)) === key(ign)) || null;
}

module.exports = { renameMember, nameTaken, ignOf };
