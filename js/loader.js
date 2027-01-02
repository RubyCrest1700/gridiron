// Keeping the projections current: the published meta and the week it names
// are taken up together, or not at all.
//
// The week is a large download and can fail on its own. Adopting the new meta
// first would show last week's players under this week's number, games and
// byes -- and nothing would ever fetch the week again. So the pair on screen
// only changes once the week has arrived; until then the last pair stays, and
// the next load() tries again. No DOM in here (main.js does the screen).

//
// `incomplete(week)` (data.js) says the week on screen is missing a small file
// whose download failed. Then the week is asked for once more per load(), even
// under the same meta; it only counts as changed if a different week came back.
//
// The week's simulations are most of the download, so they come with it only
// when the open screen needs them (`needSims`). Otherwise the week is taken up
// without them and loadSims() fetches them when a screen asks. Either way they
// belong to the pair they are shown with: loadSims looks for a newer publish
// first, and a file from another publish (`stale`, data.js) is tried once more
// under a fresh meta.json. A download that failed after costing the phone its
// data is not repeated for a minute under the same publish, unless asked for.
//
// When meta.json doesn't answer in time (`slow`, data.js) the pair on screen
// stays, or with none the publish saved on the phone is opened, and only saved
// simulations are used. The same request goes on, and its answer is taken up
// when it comes, like any other newer publish (`whenLate` tells the screen).
//
// An answer older than the pair on screen (a copy of the site not renewed yet,
// or the phone's own) never replaces it.

import { simsPending } from './engine.js';

const AGAIN_AFTER = 60000;     // ms

export function createLoader({ loadMeta, loadWeek, incomplete = () => false }) {
  const state = { meta: null, week: null, error: null };
  let running = null;
  let needSims = null;         // () => does the open screen need the simulations? null: always load them
  let simsRunning = null;
  let fetching = null;         // loadSims's download, while it runs
  let late = null;             // the answer still to come, after the wait for it was over
  let onLate = () => {};
  let onNothing = () => {};
  let failed = null;           // the last costly failure: { gen, at, error }

  /** Remember a failure that downloaded something (`spent`, data.js). */
  function note(meta, error) {
    if (error.spent) failed = { gen: meta.generated_at, at: Date.now(), error };
  }
  /** The error of a costly try under this publish in the last minute, or null. */
  const recent = (meta) => (failed && failed.gen === meta.generated_at
    && Math.abs(Date.now() - failed.at) < AGAIN_AFTER ? failed.error : null);

  /** The week for `meta`, with its simulations if the open screen needs them.
   *  `last`: this is the second try, so a stale file is a missing one.
   *  `held`: the connection hangs, so only what the phone has. */
  async function getWeek(meta, last, held) {
    for (;;) {
      if (!needSims || needSims()) {
        // One download of simulations at a time.
        if (fetching) await fetching.catch(() => {});
        const known = needSims && recent(meta);
        try {
          if (known) throw known;
          return await loadWeek(meta, meta.week, held ? { retry: true, savedOnly: true } : { retry: true });
        } catch (err) {
          if (!known) note(meta, err);
          // Only the simulations may be out of reach. A pair that has its own
          // stays on screen, whole; with none to keep, the rest of the app
          // still gets its week and the league screens say what is missing.
          if (!needSims || (err.stale && !last && !held) || (state.week && !simsPending(state.week))) throw err;
          return loadWeek(meta, meta.week, { retry: true, sims: false });
        }
      }
      const week = await loadWeek(meta, meta.week, { retry: true, sims: false });
      // A league screen was opened meanwhile: it keeps its old pair until the
      // new one is whole.
      if (!simsPending(week) || !needSims()) return week;
    }
  }

  /** A stale file is tried once more, under a fresh meta.json. */
  async function run() {
    const r = await runOnce(false);
    return r.error && r.error.stale ? runOnce(true) : r;
  }

  async function runOnce(last, answer = null) {
    try {
      let meta = answer, held = false;
      try { if (!meta) meta = await loadMeta(); } catch (err) {
        if (err.slow && (state.week || err.saved)) takeLater(err.late);
        if (!err.slow || state.week) throw err;
        // Nothing on screen: the saved publish, or with none there is only
        // the answer to wait for.
        held = !!err.saved;
        meta = held ? err.saved : await err.late;
      }
      if (state.week && meta.generated_at < state.meta.generated_at) meta = state.meta;
      // state.meta is always the meta state.week came from.
      const moved = !state.week || state.week.week !== meta.week
        || state.meta.generated_at !== meta.generated_at;
      let changed = moved;
      if (moved || incomplete(state.week)) {
        const week = await getWeek(meta, last, held);
        if (!week) throw new Error(`No data for week ${meta.week}`);
        if (!moved) changed = week !== state.week;
        state.meta = meta;
        state.week = week;
      }
      state.error = null;
      return { changed, error: null };
    } catch (error) {
      state.error = error;
      return { changed: false, error };
    }
  }

  /** Take up `answer` (a promise of a meta.json) when it comes. It is tried
   *  once: a file from another publish waits for the next load(). */
  function takeLater(answer) {
    if (late === answer) return;
    late = answer;
    answer.then(async (meta) => {
      while (running) await running;
      running = runOnce(true, meta).finally(() => { running = null; });
      const { changed } = await running;
      return changed;
    }).catch(() => false).then((changed) => {
      if (late === answer) late = null;
      if (changed) onLate(); else onNothing();
    });
  }

  /** Look for a newer publish. Resolves (never rejects) to {changed, error}:
   *  `changed` when a new meta and week were adopted, or a file the week
   *  was missing has arrived. One at a time: a call
   *  made while another is running gets that one's promise. */
  function load() {
    if (!running) running = run().finally(() => { running = null; });
    return running;
  }

  async function runSims(again) {
    if (!simsPending(state.week)) return { changed: false, error: null };
    const first = await load();
    let { changed } = first;
    // The connection hangs: what the phone has, unless Try again was tapped.
    const savedOnly = !!(first.error && first.error.slow) && !again;
    let retried = false;
    // Each turn ends it, or finds that the pair was replaced meanwhile.
    for (let turn = 0; turn < 5; turn++) {
      if (!simsPending(state.week)) return { changed, error: null };
      const { meta } = state;
      if (recent(meta)) return { changed, error: recent(meta) };
      let error = null;
      try {
        fetching = loadWeek(meta, meta.week, savedOnly ? { sims: true, savedOnly } : { sims: true });
        const week = await fetching;
        // Not if the pair was replaced meanwhile, by a newer publish or the
        // same one with a small file that had been missing: go round again.
        if (state.meta === meta) {
          // (Projections that turned out to be from another publish were
          // fetched again: other numbers, under the same meta.)
          if (['players', 'stats', 'extra'].some((k) => week[k] !== state.week[k])) changed = true;
          state.week = week;
        }
      } catch (err) { error = err; } finally { fetching = null; }
      if (error) note(meta, error);
      if (!error || state.meta !== meta) continue;
      if (!error.stale || retried || savedOnly) return { changed, error };
      retried = true;
      changed = (await load()).changed || changed;
    }
    return { changed, error: simsPending(state.week) ? new Error('The projections kept changing.') : null };
  }

  return {
    get meta() { return state.meta; },
    get week() { return state.week; },
    /** The last load's failure; null once a load has succeeded. */
    get error() { return state.error; },
    load,
    /** Load the simulations with the week only when `fn()` is true: the open
     *  screen needs them. Not called: they always come with it. */
    simsWhen(fn) { needSims = fn; },
    /** `fn()` runs when a newer publish was taken up after the load that asked
     *  for it had already gone on without it. */
    whenLate(fn) { onLate = fn; },
    /** `fn()` runs when such a late check is over and brought nothing: no
     *  newer publish, one that did not arrive, or no answer at all. */
    whenNothingLate(fn) { onNothing = fn; },
    /** A check, a late answer or a week is still on its way: files may be
     *  arriving that no saved list names yet. */
    get busy() { return !!(running || late); },
    /** Fetch the simulations for the pair on screen if it came without them.
     *  Resolves (never rejects) to {changed, error}: `changed` when a newer
     *  publish was taken up on the way (even if its simulations then failed),
     *  `error` when the pair is still without them. However many screens ask,
     *  one download. `again`: the person asked (Try again), so a failure of
     *  a moment ago doesn't count. */
    loadSims({ again = false } = {}) {
      if (again) failed = null;
      if (!simsRunning) simsRunning = runSims(again).finally(() => { simsRunning = null; });
      return simsRunning;
    },
  };
}
