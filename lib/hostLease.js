// Which PC is the host, when more than one PC is set up as one (has the bot
// token). Only one may run the Discord bot (two would both answer every post
// and run every job twice) and the public link (they'd keep taking
// https://nc-capital.pages.dev from each other).
//
// A lease row in the shared database decides it: the PC holding it renews it
// every RENEW_MS; another host PC takes it only once it has gone STALE_MS
// without a renewal (that PC is off, asleep or offline). So the first host
// keeps the job, and a standby host takes over by itself when it goes away.
//
// The bot (discord-bot/index.js) and the public link (scripts/tunnel.js) each
// hold it under the same name -- this PC's -- so on one PC they agree.
const os = require('os');
const path = require('path');
const { sql } = require('./db');

const RENEW_MS = 20 * 1000;
const STALE_SECONDS = 90;
const HOLDER = `${os.hostname()} (${path.join(__dirname, '..')})`;
const LEASE_ID = process.env.HOST_LEASE_ID || 'host'; // another id only for testing

let tableReady = null;
function ensureTable() {
  tableReady ||= sql`
    CREATE TABLE IF NOT EXISTS host_lease (
      id TEXT PRIMARY KEY,
      holder TEXT NOT NULL,
      renewed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`.catch((err) => {
    tableReady = null;
    throw err;
  });
  return tableReady;
}

// Takes or renews the lease for this PC. Returns { mine, holder }.
async function claim() {
  await ensureTable();
  const won = await sql`
    INSERT INTO host_lease (id, holder, renewed_at) VALUES (${LEASE_ID}, ${HOLDER}, now())
    ON CONFLICT (id) DO UPDATE SET holder = EXCLUDED.holder, renewed_at = now()
    WHERE host_lease.holder = EXCLUDED.holder
       OR host_lease.renewed_at < now() - make_interval(secs => ${STALE_SECONDS})
    RETURNING holder`;
  if (won.rows.length) return { mine: true, holder: HOLDER };
  const now = await sql`SELECT holder FROM host_lease WHERE id = ${LEASE_ID}`;
  return { mine: false, holder: now.rows[0]?.holder || 'another PC' };
}

// Resolves once this PC holds the lease (waiting on standby until then), then
// keeps renewing it. Calls onLost(holder) if another PC has taken it -- this
// PC was away longer than STALE_SECONDS -- so the caller can step down.
// A database error never counts as lost: the host keeps going and retries.
async function holdHostLease({ log = console.log, onLost }) {
  let said = '';
  for (;;) {
    try {
      const { mine, holder } = await claim();
      if (mine) break;
      if (holder !== said) log(`Standing by: ${holder} is the host right now. This PC takes over if it goes offline for ${STALE_SECONDS}s.`);
      said = holder;
    } catch (err) {
      if (said !== err.message) log(`Could not check which PC is the host (${err.message}) -- retrying.`);
      said = err.message;
    }
    await new Promise((r) => setTimeout(r, RENEW_MS));
  }
  log(`This PC is the host (${HOLDER}).`);
  const timer = setInterval(async () => {
    try {
      const { mine, holder } = await claim();
      if (!mine) {
        clearInterval(timer);
        log(`${holder} took over as the host while this PC was away -- standing by.`);
        onLost(holder);
      }
    } catch { /* database unreachable for now: keep going, retry */ }
  }, RENEW_MS);
  timer.unref?.();
}

module.exports = { holdHostLease, claim, HOLDER };
