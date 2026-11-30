// Version badge, bottom-right of every page ("● v1.1.0 176bda3"): which code
// this server runs, so it's easy to see whether a PC has the latest update.
// Hover for the date of that update. Included by every HTML page; adds its
// own element, so a page only needs <script src="version.js"></script>.
(async function showAppVersion() {
  let el = document.getElementById('appVersion');
  if (!el) {
    el = document.createElement('div');
    el.id = 'appVersion';
    el.className = 'app-version';
    el.setAttribute('aria-label', 'App version');
    document.body.appendChild(el);
  }
  try {
    const res = await fetch('/api/version');
    if (!res.ok) return;
    const { version, commit, date } = await res.json();
    el.textContent = `v${version}`;
    if (commit) {
      const c = document.createElement('span');
      c.className = 'app-version-commit';
      c.textContent = commit;
      el.append(c);
    }
    if (date) el.title = `Updated ${new Date(date).toLocaleString()}`;
  } catch {
    /* badge only */
  }
})();
