// Offline support. nflpred/publish.py stamps BUILD with a hash of the app's
// files, so each publish installs a fresh copy of the app shell.
const BUILD = '5a1ec8891e54';
const SHELL = `shell-${BUILD}`;
const DATA = 'data-v1';
const IMG = 'img-v1';
const SHELL_FILES = ['./', 'index.html', 'app.css', 'manifest.webmanifest',
  'js/main.js', 'js/ui.js', 'js/data.js', 'js/loader.js', 'js/engine.js', 'js/sleeper.js', 'js/espn.js',
  'js/ros.js', 'js/valuer.js', 'js/trade.js', 'js/season.js', 'js/confidence.js', 'js/picks.js', 'js/dynasty.js', 'js/dyntrade.js', 'js/confidence_dynasty.js', 'js/myteams.js',
  'js/views/week.js', 'js/views/leagues.js', 'js/views/myteams.js', 'js/views/trades.js', 'js/views/dyntrades.js', 'js/views/tradepick.js', 'js/views/compare.js', 'js/views/edges.js',
  'js/views/favorites.js', 'js/views/settings.js', 'js/views/player.js', 'js/views/news.js', 'js/views/game.js', 'js/charts.js',
  'icons/apple-touch-icon.png', 'icons/icon-192.png', 'icons/favicon-32.png'];

self.addEventListener('install', (e) => {
  // cache: 'reload' skips the browser's HTTP cache (GitHub Pages allows 10
  // minutes), so a new version never installs a stale copy of a file.
  e.waitUntil(caches.open(SHELL)
    .then((c) => c.addAll(SHELL_FILES.map((f) => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

/** Remove the copies of data files that no publish lists any more. meta.json
 *  says which are current (name and hash); those stay, however many, and so
 *  does everything while there is any doubt: no meta.json, one that can't be
 *  read, or one whose own week is not all here yet (a publish half taken up).
 *  Stopping part-way does no harm: the next run removes the rest. */
async function trimData() {
  const data = await caches.open(DATA);
  const keys = await data.keys();              // before meta.json: a file saved after this is not looked at
  const urlOf = (r) => (typeof r === 'string' ? r : r.url);
  const metaKey = keys.find((r) => urlOf(r).endsWith('/data/meta.json'));
  if (!metaKey) return;
  let meta = null;
  try { meta = await (await data.match(metaKey)).json(); } catch (_) { return; }
  const files = meta && meta.files;
  if (!files || typeof files !== 'object' || !meta.week) return;
  const base = urlOf(metaKey).slice(0, -'meta.json'.length);
  const current = new Set(Object.entries(files).map(([name, v]) => `${base}${name}?v=${v}`));
  const here = new Set(keys.map(urlOf));
  const needed = ['players', 'stats', 'extra', 'actuals'].map((n) => `${n}_${meta.week}.json`).concat('sleeper.json');
  if (!files[needed[0]] || needed.some((n) => files[n] && !here.has(`${base}${n}?v=${files[n]}`))) return;
  for (const r of keys) if (r !== metaKey && !current.has(urlOf(r))) await data.delete(r);
}

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if (k.startsWith('shell-') && k !== SHELL) await caches.delete(k);
    }
    try { await trimData(); } catch (_) { /* tried again after the next publish */ }
    await self.clients.claim();
  })());
});

// The page has taken up a newer publish (main.js): the last one's files can go.
self.addEventListener('message', (e) => {
  if (e.data === 'trim-data') e.waitUntil(trimData().catch(() => {}));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Headshots and logos: from cache when we have them.
  if (url.hostname.endsWith('espncdn.com') || url.hostname.endsWith('nfl.com') || url.hostname.endsWith('sleepercdn.com')) {
    e.respondWith(caches.open(IMG).then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      try { const r = await fetch(req); if (r.ok || r.type === 'opaque') c.put(req, r.clone()); return r; } catch (_) { return Response.error(); }
    }));
    return;
  }
  if (url.origin !== self.location.origin) return;     // Sleeper, ESPN odds: straight to the network

  // Past the saved copies, to the network. data.js saves what it gets that way
  // itself: meta.json once that publish is in use, and the right copy of a file
  // whose saved one was from another publish.
  if (url.pathname.includes('/data/') && req.cache === 'reload') return;

  if (url.pathname.endsWith('/data/meta.json')) {
    // Only a page from before data.js asked that way still gets here. Always try for the newest projections; fall back to the last copy.
    // An error page (a 404 or 500 mid-deploy) never replaces the last good copy.
    // The copy is in place before the page has the answer, so trimData never
    // judges new files by an old list.
    e.respondWith(fetch(req).then(async (r) => {
      if (!r.ok) return caches.match(req.url.split('?')[0]).then((hit) => hit || r, () => r);
      const copy = r.clone();
      try { await (await caches.open(DATA)).put(req.url.split('?')[0], copy); } catch (_) { /* no room: the page still gets it */ }
      return r;
    }).catch(() => caches.match(req.url.split('?')[0])));
    return;
  }
  if (url.pathname.includes('/data/')) {
    // Versioned (?v=hash): a given URL never changes, so cache first.
    e.respondWith(caches.open(DATA).then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      const r = await fetch(req);
      if (r.ok) c.put(req, r.clone());
      return r;
    }));
    return;
  }
  // App shell: cache first, network fallback.
  e.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req)));
});
