// Populated before the first route renders (see router.js) so every view's
// first render already reflects the real role — avoids a flash of admin
// controls that then disappear once the session check resolves.
const appSession = { role: null, username: null };

// Admin and editor share the same day-to-day editing powers (members, cave
// attendance, loot, salary, boss timers, etc.) — the existing .admin-only /
// .admin-disable classes gate on this. Only a few areas (Users management,
// the Activity Log) are admin-exclusive — those use .owner-only instead,
// gated by isAdmin() specifically.
function canEdit() {
  return appSession.role === 'admin' || appSession.role === 'editor';
}

function isAdmin() {
  return appSession.role === 'admin';
}

async function loadSession() {
  try {
    const { role, username } = await api('/api/session');
    appSession.role = role;
    appSession.username = username;
  } catch (err) {
    appSession.role = null;
    appSession.username = null;
  }
  document.body.classList.toggle('view-only', !canEdit());
  document.body.classList.toggle('not-admin', !isAdmin());
  const badge = document.getElementById('roleBadge');
  if (badge) badge.classList.toggle('hidden', canEdit());
  const whoami = document.getElementById('whoamiBadge');
  if (whoami) {
    whoami.classList.toggle('hidden', !appSession.username);
    if (appSession.username) whoami.textContent = `${appSession.username} (${appSession.role})`;
  }
}

const sessionReady = loadSession();
// (The version badge, bottom-right, is public/version.js -- on every page.)

// What the open page loaded: its GET paths and the responses, so the
// auto-refresh (router.js) can check in the background whether anything
// changed, and leave the page alone -- no redraw, no flicker -- when not.
const viewData = { paths: new Set(), lastBody: new Map() };

async function api(path, opts) {
  const method = (opts && opts.method) || 'GET';
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  if (!res.ok) {
    // Deleting something that's already gone (a double-click, or another
    // tab/PC deleted it first) has done what was asked: not an error.
    if (res.status === 404 && method === 'DELETE') {
      noteOwnChange();
      return null;
    }
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Request failed (${res.status})`);
  }
  if (method !== 'GET') noteOwnChange();
  if (res.status === 204) return null;
  const text = await res.text();
  if (method === 'GET') {
    viewData.paths.add(path);
    viewData.lastBody.set(path, text);
  }
  return text ? JSON.parse(text) : null;
}

// After a change made on this page (the page already shows it), take a new
// snapshot of the page's data, so the auto-refresh doesn't mistake our own
// change for someone else's and redraw the page 30s later. Waits for a
// moment of quiet, so a run of quick edits is one snapshot.
function noteOwnChange() {
  clearTimeout(noteOwnChange._t);
  noteOwnChange._t = setTimeout(async () => {
    for (const path of [...viewData.paths]) {
      try {
        const res = await fetch(path, { headers: { 'Content-Type': 'application/json' } });
        if (res.ok) viewData.lastBody.set(path, await res.text());
      } catch {
        /* offline for a moment: the next check redraws if needed */
      }
    }
  }, 1500);
}

// True when any data the open page loaded has changed since it was shown.
async function viewDataChanged() {
  const paths = [...viewData.paths];
  if (!paths.length) return true; // nothing known: refresh to be safe
  for (const path of paths) {
    try {
      const res = await fetch(path, { headers: { 'Content-Type': 'application/json' } });
      if (!res.ok) continue;
      if ((await res.text()) !== viewData.lastBody.get(path)) return true;
    } catch {
      /* offline for a moment: treat as unchanged */
    }
  }
  return false;
}

function toast(message) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 2500);
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str || '';
  return div.innerHTML;
}

function memberDisplayName(member) {
  return member.alias ? `${member.name} (${member.alias})` : member.name;
}

// "CAP | Name" and "CAP | Name | Alias" -> "Name" -- the guild-tag prefix isn't part of the in-game
// name, so it's stripped when copying names for pasting into the game.
function stripGuildTag(name) {
  const parts = (name || '').split('|').map((p) => p.trim()).filter(Boolean);
  return parts[1] || parts[0] || '';
}

// "2026-08-10" -> "August 10, 2026" — used wherever a cave-attendance date
// is displayed to a person, rather than typed into a date input.
function formatLongDate(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
}

// Formats just the time-of-day portion of a full timestamp (e.g. a
// cave_sessions.created_at) — paired with formatLongDate(session.date) so a
// cave session shows when it was actually logged, not just which day.
function formatTimeOfDay(isoString) {
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

// "2026-08" -> "August 2026" — a month heading above a monthly calendar.
function formatMonthYear(monthStr) {
  const d = new Date(`${monthStr}-01T00:00:00`);
  if (Number.isNaN(d.getTime())) return monthStr;
  return d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

function currentMonthValue() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function totalQty(session) {
  return session.records.reduce((sum, r) => sum + r.quantity, 0);
}

function itemIconImg(iconUrl, name, size) {
  const px = size || 32;
  const style = `width:${px}px; height:${px}px;`;
  if (iconUrl) {
    // Lazy: long lists (item list, loot lists) only load the icons in view.
    // An icon that fails to load shows as the blank tile, not a broken image.
    return `<img src="${escapeHtml(iconUrl)}" alt="" class="item-icon" loading="lazy" decoding="async" style="${style}" onerror="this.onerror=null;this.removeAttribute('src');this.classList.add('item-icon-placeholder');this.style.visibility='hidden'">`;
  }
  return `<span class="item-icon item-icon-placeholder" style="${style}" title="${escapeHtml(name || '')}"></span>`;
}

// Delegated once for every modal on the page, regardless of which view rendered it.
// Clicking the backdrop does NOT close the modal — only the explicit close button does,
// so an accidental click outside doesn't discard whatever the user was editing.
document.addEventListener('click', (e) => {
  const closeBtn = e.target.closest('[data-close]');
  if (closeBtn) {
    document.getElementById(closeBtn.getAttribute('data-close')).classList.add('hidden');
  }
});

// Mobile burger menu: toggles the nav dropdown, closes on link click or on
// clicking anywhere outside of it.
(() => {
  const toggle = document.getElementById('navToggle');
  const nav = document.getElementById('pageNav');
  if (!toggle || !nav) return;

  function closeNav() {
    nav.classList.remove('open');
    toggle.setAttribute('aria-expanded', 'false');
  }

  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = nav.classList.toggle('open');
    toggle.setAttribute('aria-expanded', String(isOpen));
  });

  nav.querySelectorAll('.nav-link').forEach((link) => {
    link.addEventListener('click', closeNav);
  });

  document.addEventListener('click', (e) => {
    if (nav.classList.contains('open') && !nav.contains(e.target) && e.target !== toggle) {
      closeNav();
    }
  });
})();
