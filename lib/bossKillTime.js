// Moves a boss's timer to a kill time read from a post's screenshots.
//
// Forward only, with one exception: the boss-kill poll sees the post first and
// starts the timer from the time it was POSTED, which can be hours after the
// kill. When the timer still stands on that same post, the real (earlier) kill
// time replaces it -- otherwise the next spawn ping comes that much too late.
// Never back 12 hours or more: that would be an older kill, not this one.
const { sql } = require('./db');

async function moveTimerToKill(bossId, killedAt, messageId) {
  const at = new Date(killedAt).toISOString();
  await sql`
    UPDATE boss_timers t SET last_killed_at = ${at}::timestamptz
    WHERE t.id = ${bossId} AND (
      t.last_killed_at IS NULL
      OR t.last_killed_at < ${at}::timestamptz
      OR (
        t.last_killed_at < ${at}::timestamptz + interval '12 hours'
        AND EXISTS (
          SELECT 1 FROM boss_kill_history h
          WHERE h.boss_id = t.id AND h.message_id = ${messageId} AND h.killed_at = t.last_killed_at
        )
      )
    )
  `;
}

module.exports = { moveTimerToKill };
