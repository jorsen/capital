const VIEW_TITLES = {
  members: 'Capital Members — Capital Records',
  knights: 'Knight Members — Capital Records',
  queue: 'Insignia Queue — Capital Records',
  loot: 'Guild Dungeon Loot — Capital Records',
  'loot-session': 'Loot Details — Capital Records',
  caves: 'Cave Attendance — Capital Records',
  'cave-date': 'Cave Date — Capital Records',
  'cave-session': 'Cave Details — Capital Records',
  'cave-report': 'Cave Attendance Report — Capital Records',
  'cave-loot-list': 'Cave Loot List — Capital Records',
  'cave-salary': 'Cave Salary — Capital Records',
  'cave-schedule': 'Cave Schedule — Capital Records',
  items: 'Item Report — Capital Records',
  bosses: 'Boss Timers — Capital Records',
  'world-dungeon': 'World Dungeon Schedule — Capital Records',
  'world-dungeon-salary': 'World Dungeon Salary — Capital Records',
  users: 'Users — Capital Records',
  'activity-log': 'Activity Log — Capital Records',
};
const VALID_VIEWS = ['members', 'knights', 'queue', 'loot', 'loot-session', 'caves', 'cave-date', 'cave-session', 'cave-report', 'cave-loot-list', 'cave-salary', 'cave-schedule', 'items', 'bosses', 'world-dungeon', 'world-dungeon-salary', 'users', 'activity-log'];
const ADMIN_ONLY_VIEWS = ['users', 'activity-log'];

// Knight Members is the Members screen showing everyone (members-view.js).
const VIEW_SCREEN = { knights: 'members' };
function showView(name) {
  document.querySelectorAll('.view').forEach((v) => v.classList.add('hidden'));
  const el = document.getElementById(`view-${VIEW_SCREEN[name] || name}`);
  if (el) el.classList.remove('hidden');

  document.querySelectorAll('.nav-link').forEach((a) => a.classList.remove('active'));
  const link = document.querySelector(`.nav-link[data-view="${name}"]`);
  if (link) link.classList.add('active');
}

function parseRoute() {
  // A new page (or a redraw): start tracking what it loads afresh.
  viewData.paths = new Set();
  const hash = window.location.hash.replace(/^#\/?/, '');
  const [view, param] = hash.split('/');
  let activeView = VALID_VIEWS.includes(view) ? view : 'members';
  if (ADMIN_ONLY_VIEWS.includes(activeView) && !isAdmin()) {
    window.location.hash = '#/members';
    return;
  }

  showView(activeView);
  document.title = VIEW_TITLES[activeView] || 'Capital Records';

  // Boss Timers polls the server every 5s while its view is open; stop that
  // the moment we navigate anywhere else, or it keeps hitting the database
  // in the background for as long as the tab stays open.
  if (activeView !== 'bosses' && typeof stopBossTimerPolling === 'function') stopBossTimerPolling();

  if (activeView === 'members') loadMembersData('capital').catch((err) => toast(err.message));
  if (activeView === 'knights') loadMembersData('all').catch((err) => toast(err.message));
  if (activeView === 'queue') loadQueueData().catch((err) => toast(err.message));
  if (activeView === 'loot') loadLootData().catch((err) => toast(err.message));
  if (activeView === 'loot-session') loadSessionData(param);
  if (activeView === 'caves') loadCaveData().catch((err) => toast(err.message));
  if (activeView === 'cave-date') loadCaveDateData(param).catch((err) => toast(err.message));
  if (activeView === 'cave-session') loadCaveSessionData(param);
  if (activeView === 'cave-report') loadCaveReportData().catch((err) => toast(err.message));
  if (activeView === 'cave-loot-list') loadCaveLootListData().catch((err) => toast(err.message));
  if (activeView === 'cave-salary') loadCaveSalaryData().catch((err) => toast(err.message));
  if (activeView === 'cave-schedule') loadCaveScheduleData().catch((err) => toast(err.message));
  if (activeView === 'items') loadItemReportData().catch((err) => toast(err.message));
  if (activeView === 'bosses') {
    loadBossTimerData().catch((err) => toast(err.message));
    loadBossHistoryData().catch((err) => toast(err.message));
  }
  if (activeView === 'world-dungeon') loadWorldDungeonScheduleData().catch((err) => toast(err.message));
  if (activeView === 'world-dungeon-salary') loadWorldDungeonSalaryData(param).catch((err) => toast(err.message));
  if (activeView === 'users') loadUsersData().catch((err) => toast(err.message));
  if (activeView === 'activity-log') loadActivityLogData().catch((err) => toast(err.message));
}

window.addEventListener('hashchange', parseRoute);

// Live data: changes made elsewhere (the Discord bot, another PC, another
// tab) show up without a manual reload. The open page reloads its data when
// you come back to the tab, and every 30s while you're not using it. Never
// while you're typing or have a dialog open, so nothing you're editing is
// lost; month/page selections are kept by each view's own state. Boss
// Timers is left out: it already polls every 5s.
const AUTO_REFRESH_IDLE_MS = 30000;
let lastRefreshAt = Date.now();
let lastActivityAt = Date.now();
['pointerdown', 'keydown', 'input', 'wheel', 'touchstart'].forEach((type) =>
  window.addEventListener(type, () => { lastActivityAt = Date.now(); }, { passive: true, capture: true })
);
function canAutoRefresh() {
  if (document.hidden) return false;
  const view = window.location.hash.replace(/^#\/?/, '').split('/')[0] || 'members';
  if (view === 'bosses') return false;
  const active = document.activeElement;
  if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return false;
  if (document.querySelector('.modal-overlay:not(.hidden), dialog[open]')) return false;
  return true;
}
// Checks the page's data in the background and redraws only when something
// actually changed (the page used to redraw -- flicker, scroll jump -- every
// 30 seconds even when nothing had). The scroll position is kept.
let autoRefreshing = false;
async function autoRefresh() {
  if (!canAutoRefresh() || autoRefreshing) return;
  autoRefreshing = true;
  lastRefreshAt = Date.now();
  try {
    const route = window.location.hash;
    if (!(await viewDataChanged())) return;
    if (window.location.hash !== route || !canAutoRefresh()) return; // moved on meanwhile
    const x = window.scrollX, y = window.scrollY;
    parseRoute();
    // The page redraws once its data arrives: put the scroll back then too.
    [0, 300, 900].forEach((ms) => setTimeout(() => window.scrollTo(x, y), ms));
  } finally {
    autoRefreshing = false;
  }
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - lastRefreshAt > 10000) autoRefresh();
});
setInterval(() => {
  const now = Date.now();
  if (now - lastActivityAt > AUTO_REFRESH_IDLE_MS && now - lastRefreshAt > AUTO_REFRESH_IDLE_MS) autoRefresh();
}, 5000);
// Waits for the role check (see common.js) so the very first render already
// knows whether to show admin controls, instead of showing them and then
// yanking them away once the session check resolves a moment later.
sessionReady.then(parseRoute);
