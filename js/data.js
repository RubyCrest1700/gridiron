// The week's bundle: what nflpred/publish.py wrote, loaded onto the phone.
//
// meta.json is always fetched fresh; every other file is requested with its
// content hash (?v=...), so the service worker can keep it forever and a new
// version is a new URL.
//
// The simulations are most of a week's download, and only the league screens,
// Start/Sit and the player card's chart use them. loadWeek can leave them out:
// the week then carries engine.js's SIMS_NOT_LOADED in their place, and asking
// again with them gives a new week object, so nothing remembered against the
// old one is reused.

import { SIMS_NOT_LOADED } from './engine.js';

// The heavy parts are about 35 MB a week once decoded, so only two are held:
// the current week's and one other (Recap walks every finished week). The
// small files and built week objects of the weeks let go are let go with them.
const weekCache = new Map();     // { players, sims } promises, by week and their hashes (see heavyPart)
const smallFiles = new Map();    // file name -> { v: hash, p: its contents }
const builtWeeks = new Map();    // week number -> the last week object put together
let currentKey = null;           // the heavy part last asked for as the current week
let base = 'data/';

export function setBase(url) { base = url.endsWith('/') ? url : `${url}/`; }

async function getJSON(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(`${r.status} fetching ${url}`);
  return r.json();
}

const META_WAIT = 5000;                // ms a screen waits for the newest meta.json
const META_END = 60000;                // ms before a request that never answers is given up
let check = null;                      // the one request for meta.json on its way

/** The newest meta.json; with the site out of reach, the saved one. One request
 *  at a time: a call made while one is on its way waits for that one. If it
 *  hasn't come META_WAIT after it was sent the connection is slow or hanging:
 *  an error with `slow` set, the answer that may still come as `late`, and the
 *  saved publish as `saved` if all of it is on this phone (else null). */
export async function loadMeta() {
  // (A phone that was asleep runs no timers: the request may be long dead.)
  if (check && Date.now() - check.at >= META_END) check.end();
  if (!check) check = askForMeta();
  const { answer, slow } = check;
  const first = await Promise.race([answer.then((meta) => ({ meta })), slow]);
  if (first) return first.meta;
  const err = new Error(`408 fetching ${base}meta.json`);
  err.slow = true;
  err.late = answer;
  const saved = await savedMeta();
  err.saved = saved && await allSaved(saved) ? saved : null;
  throw err;
}

function askForMeta() {
  const url = `${base}meta.json`;
  const stop = typeof AbortController === 'undefined' ? null : new AbortController();
  const c = { at: Date.now() };
  const ended = new Promise((_, no) => {
    c.end = () => {
      if (check === c) check = null;
      no(new Error(`408 fetching ${url}`));
      if (stop) stop.abort();
    };
  });
  let wait = null;
  c.slow = new Promise((go) => { wait = setTimeout(() => go(null), META_WAIT); });
  const end = setTimeout(c.end, META_END);
  // `reload` goes past the service worker (sw.js), so that ending it here
  // really ends it, and so that only saveMeta decides which list is saved.
  const asked = getJSON(url, { cache: 'reload', ...(stop ? { signal: stop.signal } : {}) }).catch(async (err) => {
    const saved = await savedMeta();
    if (saved) return saved;
    throw err;
  });
  c.answer = Promise.race([asked, ended]).finally(() => {
    clearTimeout(wait);
    clearTimeout(end);
    if (check === c) check = null;
  });
  c.answer.catch(() => {});            // nobody may be waiting for it any more
  return c;
}

async function savedMeta() {
  try { return await (await (await caches.open(SAVED)).match(`${base}meta.json`)).json(); } catch (_) { return null; }
}

/** Is everything the app opens with, for this publish, saved on the phone?
 *  (The same files as sw.js's trimData.) */
async function allSaved(meta) {
  const files = meta.files || {}, players = `players_${meta.week}.json`;
  if (!files[players]) return false;
  for (const name of [players, ...smallNames(meta.week)]) {
    if (files[name] && !(await isSaved(ver(meta, name)))) return false;
  }
  return true;
}

/** Save the list of the publish in use: the app opens offline with the files it
 *  names, and the service worker removes all others. So not before those files
 *  are saved, and not over a newer publish another tab has taken up. True once
 *  the saved list is this one; false: try again later. */
export async function saveMeta(meta) {
  const was = await savedMeta();
  if (was && was.generated_at > meta.generated_at && await allSaved(was)) return false;
  if (!(await allSaved(meta))) return false;
  try {
    await (await caches.open(SAVED)).put(`${base}meta.json`, new Response(JSON.stringify(meta)));
    return true;
  } catch (_) { return false; }        // no room
}

const ver = (meta, f) => `${base}${f}?v=${(meta.files || {})[f] || ''}`;

function isGzip(raw) {
  const head = new Uint8Array(raw, 0, Math.min(2, raw.byteLength));
  return head[0] === 0x1f && head[1] === 0x8b;
}

function tooOld() {
  const err = new Error('This phone needs iOS 16.4 or later to read the simulations.');
  err.unsupported = true;              // trying again won't help: say this instead
  return err;
}

/** A gzipped file's contents. Tolerates a server that already decompressed it
 *  (Content-Encoding: gzip) by checking the magic bytes. */
async function gunzip(raw) {
  if (!isGzip(raw)) return raw;
  if (typeof DecompressionStream === 'undefined') throw tooOld();
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

// The site ignores ?v=: a page whose meta.json is from before the latest
// publish is handed the newest file under the old address, and the service
// worker keeps it there. An old index over new simulations would give players
// each other's numbers, so both files are checked against the hash meta.json
// lists (publish.py: the first 10 characters of the file's SHA-1). So are the
// projections they are shown with (projectionFile, renewMixed). A saved copy
// that turns out wrong is only ever replaced, by a right one: until there is
// one it is what the rest of the app opens with offline.
const SAVED = 'data-v1';               // the service worker's copies (sw.js)
const STALL = 60000;                   // ms without a byte before a download is given up
const wrong = new Set();               // simulation files whose address last held another publish's
const mixed = new Set();               // the same for the projections in use (see projectionFile)
const canHash = () => typeof crypto !== 'undefined' && !!crypto.subtle && typeof TextDecoder !== 'undefined';
const textOf = (raw) => new TextDecoder().decode(raw);

async function hashOf(raw) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-1', raw));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 10);
}

async function isSaved(url) {
  try { return !!(await (await caches.open(SAVED)).match(url)); } catch (_) { return false; }
}
async function saveCopy(url, raw) {
  try { await (await caches.open(SAVED)).put(url, new Response(raw)); } catch (_) { /* no storage, or no room */ }
}

/** A file's bytes, given up once nothing has arrived for STALL: a slow
 *  download that keeps moving is never cut off. `fresh` goes past every saved
 *  copy (sw.js leaves those requests alone). An error that came after part of
 *  the file has `spent` set: the loader won't repeat it straight away. */
async function getBytesMoving(url, fresh = false) {
  const stop = typeof AbortController === 'undefined' ? null : new AbortController();
  let timer = null, answered = false;
  const moving = (step) => new Promise((yes, no) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const err = new Error(`408 fetching ${url}`);
      err.spent = true;
      no(err);
      if (stop) stop.abort();
    }, STALL);
    step.then(yes, no);
  });
  try {
    const r = await moving(fetch(url, { ...(fresh ? { cache: 'reload' } : {}), ...(stop ? { signal: stop.signal } : {}) }));
    if (!r.ok) throw new Error(`${r.status} fetching ${url}`);
    answered = true;
    if (!r.body || !r.body.getReader) { clearTimeout(timer); return await r.arrayBuffer(); }
    const reader = r.body.getReader(), parts = [];
    let size = 0;
    for (;;) {
      const { done, value } = await moving(reader.read());
      if (done) break;
      parts.push(value);
      size += value.byteLength;
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.byteLength; }
    return all.buffer;
  } catch (err) {
    if (answered) err.spent = true;
    throw err;
  } finally { clearTimeout(timer); }
}

/** One of the current week's simulation files, as bytes. A file from another
 *  publish is an error with `stale` set (and `spent`, unless it was a saved
 *  copy: then the site may well have the right one). */
async function simsFile(meta, name) {
  const url = ver(meta, name);
  const again = wrong.has(url);
  const saved = !again && await isSaved(url);
  const raw = await getBytesMoving(url, again);
  // (A .gz the server unpacked on the way can't be checked; its length is.)
  const unpacked = name.endsWith('.gz') && !isGzip(raw);
  if (!unpacked && await hashOf(raw) !== meta.files[name]) {
    wrong.add(url);
    throw staleFile(name, !saved);
  }
  if (again) { wrong.delete(url); await saveCopy(url, raw); }
  return raw;
}

/** The current week's players, stat ranges, or kickers and defences. One from
 *  another publish does on its own, as it always has (its numbers are the
 *  newer ones), but is noted: it is never shown beside simulations. */
async function projectionFile(meta, w, name) {
  const v = (meta.files || {})[name];
  if (w !== meta.week || !v || !canHash()) return getJSON(ver(meta, name));
  const url = ver(meta, name);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} fetching ${url}`);
  const raw = await r.arrayBuffer();
  if (await hashOf(raw) === v) mixed.delete(url); else mixed.add(url);
  return JSON.parse(textOf(raw));
}

/** The projections in use for week `w` that came from another publish. */
const mixedNames = (meta, w) => (w !== meta.week ? []
  : [`players_${w}.json`, `stats_${w}.json`, `extra_${w}.json`].filter((name) => mixed.has(ver(meta, name))));

/** Before simulations are put beside projections: ask the site once more for
 *  any that came from another publish. The right one takes the wrong one's
 *  place, here and among the saved copies; until then the wrong one stays,
 *  and it is an error with `stale` set. */
async function renewMixed(meta, w) {
  const names = mixedNames(meta, w);
  let spent = false;
  await Promise.all(names.map(async (name) => {
    const url = ver(meta, name);
    let raw;
    try { raw = await getBytesMoving(url, true); } catch (err) { spent = spent || !!err.spent; return; }
    if (await hashOf(raw) !== meta.files[name]) { spent = true; return; }
    await saveCopy(url, raw);
    const value = JSON.parse(textOf(raw));
    if (name.startsWith('players')) {
      const part = weekCache.get(heavyKey(meta, w));
      if (part) part.players = Promise.resolve(playersPart(value));
    } else {
      smallFiles.set(name, { v: meta.files[name], at: meta.generated_at, failed: false, again: false, has: true, value, p: Promise.resolve(value) });
    }
    mixed.delete(url);
  }));
  const left = names.find((name) => mixed.has(ver(meta, name)));
  if (left) throw staleFile(left, spent);
}
function staleFile(name, spent) {
  const err = new Error(`${name} is from another publish`);
  err.stale = true;
  err.spent = spent;
  return err;
}

/** A week's simulations, decoded; null when none were published. With
 *  `savedOnly` they are read if this phone has them, never downloaded. */
async function simsPart(meta, w, savedOnly) {
  if (!(meta.sims || {})[String(w)]) return null;
  const index = `simsidx_${w}.json`, blob = `sims_${w}.bin.gz`;
  // Finished weeks (Recap) are read as they come, as they always were. Hashing
  // needs https, which the site always is.
  const check = w === meta.week && !!(meta.files || {})[index] && !!(meta.files || {})[blob]
    && canHash();
  // Don't download what can't be unpacked.
  if (check && typeof DecompressionStream === 'undefined') throw tooOld();
  if (savedOnly) {
    for (const url of [ver(meta, index), ver(meta, blob)]) {
      if (wrong.has(url) || !(await isSaved(url))) throw new Error(`408 fetching ${url}`);
    }
  }
  // Both are waited for even when one fails, so trying again never runs
  // beside what is left of the last try.
  const got = await Promise.allSettled(check
    ? [simsFile(meta, index).then((raw) => JSON.parse(textOf(raw))), simsFile(meta, blob)]
    : [getJSON(ver(meta, index)), getBytes(ver(meta, blob))]);
  const bad = got.find((r) => r.status === 'rejected');
  if (bad) throw bad.reason;
  const [layout, raw] = got.map((r) => r.value);
  const buf = await gunzip(raw);
  if (check && layout.bytes && buf.byteLength !== layout.bytes) throw staleFile(blob, true);
  return decodeSims(layout, buf);
}

async function getBytes(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} fetching ${url}`);
  return r.arrayBuffer();
}

function decodeSims(layout, buf) {
  const groups = {};
  let nSims = 0;
  for (const [group, g] of Object.entries(layout.groups || {})) {
    const n = g.n_sims;
    nSims = n;
    const stats = {};
    for (const s of g.stats) {
      stats[s.name] = { data: new Int16Array(buf, s.offset, g.ids.length * n), scale: s.scale };
    }
    groups[group] = { ids: g.ids, index: new Map(g.ids.map((id, i) => [String(id), i])), nSims: n, stats };
  }
  return { groups, nSims };
}

/** meta.kickoffs, with `final: true` on each team whose game the published
 *  score (meta.games) says is over. Nothing is added while no game is final. */
function withFinals(kickoffs, games) {
  const done = new Set();
  for (const g of games || []) if (g && g.final === true) { done.add(g.home); done.add(g.away); }
  if (!done.size) return kickoffs;
  const out = {};
  for (const [team, k] of Object.entries(kickoffs)) {
    out[team] = done.has(team) && k && typeof k === 'object' ? { ...k, final: true } : k;
  }
  return out;
}

/**
 * One week, decoded. { week, players: Map(id -> card), stats: {id: dists},
 * extra: Map('K|id' -> meta), sims: {groups, nSims} | null | SIMS_NOT_LOADED,
 * sleeper: {sleeper_id: [model_id, name, pos, team, injury]}, kickoffs, actuals }
 * With `sims: false` the simulations are not downloaded; if this phone holds
 * them already (or none were published) the week has them all the same.
 * With `savedOnly: true` (the connection hangs) they come from this phone's
 * saved copies or not at all.
 */
export async function loadWeek(meta, w, { retry = false, sims = true, savedOnly = false } = {}) {
  // Each part follows its own hash: a publish that only moves the live points
  // downloads only those, and the simulations are not fetched or decoded again.
  // `retry` (the loader's call) asks once more for a small file that failed.
  const small = smallNames(w);
  const heavy = heavyPart(meta, w, sims, savedOnly);
  const got = await Promise.allSettled([
    heavy.players,
    sims ? heavy.sims : null,
    smallFile(meta, small[0], {}, retry),
    smallFile(meta, small[1], [], retry),
    smallFile(meta, small[2]),
    smallFile(meta, small[3], {}, retry),
  ]);
  const bad = got.find((r) => r.status === 'rejected');
  if (bad) {
    // The connection is down: a small file that failed with it is asked for
    // again by the next call, so trying again fetches the whole week, as it
    // always has. What it held before stays, in case that try fails too.
    for (const name of small) { const s = smallFiles.get(name); if (s && s.failed) s.again = true; }
    throw bad.reason;
  }
  const [players, , stats, extra, sleeper, actuals] = got.map((r) => r.value);
  let simsNow = heavy.simsNow;
  if (simsNow && simsNow !== SIMS_NOT_LOADED && mixedNames(meta, w).length) {
    if (sims) {
      if (savedOnly) throw staleFile(mixedNames(meta, w)[0], false);
      await renewMixed(meta, w);
      return loadWeek(meta, w);        // from what is held now
    }
    simsNow = SIMS_NOT_LOADED;         // held, but not to be shown with these projections
  }
  const kickoffs = w === meta.week ? withFinals(meta.kickoffs || {}, meta.games) : {};
  const parts = [players, simsNow, stats, extra, sleeper, actuals];
  const kick = JSON.stringify(kickoffs);
  // The same parts are the same week object, so whatever is remembered
  // against it (see espn.js withPlayers) holds until something changes.
  const built = builtWeeks.get(w);
  if (built && built.kick === kick && built.parts.every((x, i) => x === parts[i])) return built.week;
  const week = {
    week: w,
    players: players.players,
    order: players.order,
    stats,
    extra: extraMap(extra),
    sims: simsNow,
    sleeper,
    kickoffs,
    actuals,
  };
  builtWeeks.set(w, { parts, kick, week });
  return week;
}

const extraMaps = new WeakMap();        // the same list gives the same Map
function extraMap(list) {
  if (!extraMaps.has(list)) extraMaps.set(list, new Map(list.map((e) => [`${e.kind}|${e.id}`, e])));
  return extraMaps.get(list);
}
const playersPart = (cards) => ({ players: new Map(cards.map((c) => [c.id, c])), order: cards });

function heavyKey(meta, w) {
  const files = meta.files || {};
  return `${w}|${files[`players_${w}.json`]}|${files[`sims_${w}.bin.gz`]}|${files[`simsidx_${w}.json`] || ''}`;
}
const weekOf = (key) => Number(key.split('|')[0]);

const WEEK_FILE = /^(?:stats|extra|actuals)_(\d+)\.json$/;

/** Lets go of every heavy part but the one about to be added (`key`), the
 *  current week's, and -- when it is the current week being added -- the
 *  other week added last. The current week is the one last asked for as
 *  such (`currentKey`), not this call's: Recap may be walking the past weeks
 *  under an older meta than the loader's. The week objects built from the
 *  dropped weeks go too (they point at the same simulations), and so do
 *  those weeks' small files. */
function dropOtherWeeks(key) {
  let spare = null;
  if (key === currentKey) for (const k of weekCache.keys()) if (k !== key && weekOf(k) !== weekOf(key)) spare = k;
  const kept = new Set([key, currentKey, spare].filter(Boolean).map(weekOf));
  for (const k of [...weekCache.keys()]) if (k !== key && k !== currentKey && k !== spare) weekCache.delete(k);
  for (const w of [...builtWeeks.keys()]) if (!kept.has(w)) builtWeeks.delete(w);
  for (const name of [...smallFiles.keys()]) {
    const m = WEEK_FILE.exec(name);
    if (m && !kept.has(Number(m[1]))) smallFiles.delete(name);
  }
}

/** The players and their decoded simulations: megabytes, so kept only while
 *  their hashes hold, and only for two weeks (see dropOtherWeeks).
 *  { players, sims: promises (sims null until asked for),
 *    simsNow: the simulations once they are here, else SIMS_NOT_LOADED }.
 *  Everyone who asks shares the one download. Simulations that failed are
 *  asked for again next time, and players that failed take them along. */
function heavyPart(meta, w, withSims, savedOnly) {
  const key = heavyKey(meta, w);
  if (w === meta.week) currentKey = key;
  let part = weekCache.get(key);
  if (!part) {
    dropOtherWeeks(key);
    const made = { players: null, sims: null,
      simsNow: (meta.sims || {})[String(w)] ? SIMS_NOT_LOADED : null };
    made.players = projectionFile(meta, w, `players_${w}.json`).then(playersPart);
    made.players.catch(() => { if (weekCache.get(key) === made) weekCache.delete(key); });
    weekCache.set(key, made);
    part = made;
  }
  if (withSims && !part.sims) {
    const p = simsPart(meta, w, savedOnly).then((sims) => { part.simsNow = sims; return sims; });
    part.sims = p;
    p.catch(() => { if (part.sims === p) part.sims = null; });
  }
  return part;
}

const smallNames = (w) => [`stats_${w}.json`, `extra_${w}.json`, 'sleeper.json', `actuals_${w}.json`];

/** True while one of this week's small files (live points, stat ranges,
 *  kickers and defences) is standing in for a download that failed: the week
 *  is usable, and loadWeek with `retry` is worth calling again. */
export function incomplete(week) {
  return !!week && smallNames(week.week).some((name) => !!(smallFiles.get(name) || {}).failed);
}

/** One small file, by name. The same hash gives the same object back; a new
 *  hash replaces it (and lets go of the old one). With a `fallback` a failed
 *  download is what the file held before -- the same object, so the week is
 *  not rebuilt -- or `fallback` if it never arrived. That stand-in is kept, so
 *  the file is not asked for on every call: it is tried again when `retry` is
 *  set, after a failed week, and after the next publish. Without a `fallback`
 *  a failure is an error and the next call tries again. */
function smallFile(meta, name, fallback, retry = false) {
  const files = meta.files || {};
  const v = files[name];
  const have = smallFiles.get(name);
  const stale = have && have.failed && (retry || have.again || have.at !== meta.generated_at);
  if (have && have.v === v && !stale) return have.p;
  const slot = { v, at: meta.generated_at, failed: false, again: false, has: false, value: undefined, p: null };
  const keep = (value) => { slot.has = true; slot.value = value; return value; };
  // The site holds only the files meta.json lists (nflpred/publish.py), so an
  // optional file it does not list is not there to ask for.
  const ask = fallback !== undefined && !(name in files)
    ? Promise.resolve(fallback) : projectionFile(meta, WEEK_FILE.test(name) && !name.startsWith('actuals')
      ? Number(WEEK_FILE.exec(name)[1]) : null, name);
  slot.p = ask.then(keep, (err) => {
    if (fallback === undefined) {
      if (smallFiles.get(name) === slot) smallFiles.delete(name);
      throw err;
    }
    slot.failed = true;
    return keep(have && have.has ? have.value : fallback);
  });
  smallFiles.set(name, slot);
  return slot.p;
}

export async function loadExtraFile(meta, name) {
  return getJSON(ver(meta, name));
}

/** For the tests: which weeks' heavy parts, built week objects and small
 *  files are held. */
export const heldForTest = () => ({ heavy: [...weekCache.keys()].map(weekOf),
  built: [...builtWeeks.keys()], small: [...smallFiles.keys()] });
