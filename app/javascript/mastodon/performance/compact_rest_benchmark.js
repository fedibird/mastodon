import { fromJS } from 'immutable';

import {
  importFetchedAccounts,
  importFetchedStatuses,
} from '../actions/importer';
import { fetchRelationshipsFromStatuses, fetchRelationshipsSuccess } from '../actions/accounts';
import { TIMELINE_EXPAND_SUCCESS } from '../actions/timelines';
import accountsReducer from '../reducers/accounts';
import filtersReducer from '../reducers/filters';
import pollsReducer from '../reducers/polls';
import relationshipsReducer from '../reducers/relationships';
import statusesReducer from '../reducers/statuses';
import timelinesReducer from '../reducers/timelines';

// Explicit harness. Nothing in the application entry imports this module.
// Elapsed times here are harness clocks, not a browser performance profile.

const clock = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

export const RUNTIME = 'not_a_browser_profile';

export function summarize(values) {
  const numbers = (values || []).filter(value => typeof value === 'number' && !Number.isNaN(value));

  if (numbers.length === 0) {
    return { n: 0 };
  }

  const sorted = numbers.slice().sort((left, right) => left - right);
  const count = sorted.length;
  const mean = numbers.reduce((sum, value) => sum + value, 0) / count;
  const variance = count < 2 ? null : numbers.reduce((sum, value) => sum + ((value - mean) ** 2), 0) / (count - 1);

  return {
    n: count,
    min: sorted[0],
    max: sorted[count - 1],
    range: sorted[count - 1] - sorted[0],
    mean,
    variance,
    median: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p95_note: count < 20 ? 'small_sample_reference_only' : null,
  };
}

function percentile(sorted, percent) {
  const rank = Math.ceil((percent / 100) * sorted.length);

  return sorted[Math.max(rank, 1) - 1];
}

export function createImportState(overrides = {}) {
  let state = fromJS({
    accounts: {},
    statuses: {},
    polls: {},
    filters: {},
    relationships: { updateCount: 0 },
    timelines: {},
    filterMatches: { baseline: false },
    externalBoosts: {},
  });

  Object.keys(overrides).forEach(key => {
    state = state.set(key, overrides[key]);
  });

  return state;
}

function reduceState(state, action) {
  return state
    .set('accounts', accountsReducer(state.get('accounts'), action))
    .set('statuses', statusesReducer(state.get('statuses'), action))
    .set('polls', pollsReducer(state.get('polls'), action))
    .set('filters', filtersReducer(state.get('filters'), action))
    .set('relationships', relationshipsReducer(state.get('relationships'), action))
    .set('timelines', timelinesReducer(state.get('timelines'), action));
}

const inflight = new Set();

export function trackRequest(promise) {
  const tracked = Promise.resolve(promise);
  inflight.add(tracked);
  return tracked;
}

export async function drainInflight() {
  let guard = 0;

  while (inflight.size > 0 && guard < 20) {
    guard += 1;
    const pending = Array.from(inflight);
    await Promise.all(pending.map(item => item.then(() => undefined, () => undefined)));
    pending.forEach(item => inflight.delete(item));
  }

  return inflight.size === 0;
}

function addTime(timing, key, elapsed) {
  timing[key] += elapsed;
}

let dispatchGeneration = 0;

export function runDispatch(state, work) {
  inflight.clear();
  const token = ++dispatchGeneration;
  const actions = [];
  const timing = { syncReducer: 0, followupReducer: 0, syncThunk: 0, followupThunk: 0, phase: 'sync' };
  const holder = { state };
  const dispatch = (action) => {
    if (token !== dispatchGeneration) {
      return action;
    }

    if (typeof action === 'function') {
      const reducerBefore = timing.syncReducer + timing.followupReducer;
      const thunkBefore = timing.syncThunk + timing.followupThunk;
      const startedThunk = clock();
      const result = action(dispatch, () => holder.state);
      const own = Math.max(0, clock() - startedThunk - ((timing.syncReducer + timing.followupReducer) - reducerBefore) - ((timing.syncThunk + timing.followupThunk) - thunkBefore));
      addTime(timing, timing.phase === 'sync' ? 'syncThunk' : 'followupThunk', own);
      return result;
    }

    const started = clock();
    holder.state = reduceState(holder.state, action);
    addTime(timing, timing.phase === 'sync' ? 'syncReducer' : 'followupReducer', clock() - started);

    actions.push(action.type);
    return action;
  };
  const started = clock();
  const pending = work(dispatch);
  const importMs = Math.max(0, clock() - started - timing.syncReducer);

  return {
    get state() {
      return holder.state;
    },
    actions,
    pending,
    timing,
    sync_action_count: actions.length,
    import_ms: importMs,
    reducer_ms: timing.syncReducer,
    phases_sum_ms: importMs + timing.syncReducer,
    runtime: RUNTIME,
    network: 'unmeasured',
  };
}

export async function settleRun(run, flush) {
  run.timing.phase = 'followup';
  const started = clock();

  if (run.pending && typeof run.pending.then === 'function') {
    await run.pending;
  }

  const drained = await drainInflight();
  let flushed = true;

  if (typeof flush === 'function') {
    await flush();
    flushed = await drainInflight();
  }

  run.followup_reducer_ms = run.timing.followupReducer;
  run.followup_thunk_ms = run.timing.followupThunk;
  run.async_elapsed_ms = Math.max(0, clock() - started);
  run.async_unseparated_ms = Math.max(0, run.async_elapsed_ms - run.followup_reducer_ms - run.followup_thunk_ms);
  run.async_elapsed_definition = 'wall of returned promises and tracked in-flight work. Includes mock wait plus response-handler CPU. Not a pure wait.';
  run.followup_actions = run.actions.slice(run.sync_action_count);
  run.settled_phases_sum_ms = run.phases_sum_ms + run.followup_reducer_ms + run.followup_thunk_ms;
  run.pending_timers = pendingTimerCount();
  run.pending_timers_scope = run.pending_timers === null ? 'unverified_without_fake_timers' : 'jest_fake_timers';
  if (!drained || !flushed) {
    run.terminal = 'incomplete_inflight';
    run.inflight_remaining = inflight.size;
    inflight.clear();
  } else if (run.pending_timers) {
    run.terminal = 'incomplete_timers';
  } else {
    run.terminal = 'returned_promise_and_tracked_inflight';
  }
  run.mock_network = 'not_real_http';
  return run;
}

function pendingTimerCount() {
  if (typeof jest === 'undefined' || typeof jest.isMockFunction !== 'function' || !jest.isMockFunction(setTimeout)) {
    return null;
  }

  try {
    return jest.getTimerCount();
  } catch (error) {
    return null;
  }
}

export function inflightCount() {
  return inflight.size;
}

export function parsePayload(text) {
  const started = clock();
  const value = JSON.parse(text);

  return {
    value,
    json_parse_ms: clock() - started,
    runtime: RUNTIME,
  };
}

// Same sequence as expandTimeline when the body has statuses and accounts.
export function importCompact(dispatch, payload) {
  dispatch(importFetchedAccounts(payload.accounts || []));
  dispatch(importFetchedStatuses((payload.statuses || []).concat(payload.referenced_statuses || [])));
  dispatch(fetchRelationshipsSuccess(payload.relationships || []));
}

// Same sequence as expandTimeline's array fallback.
export function importNested(dispatch, statuses) {
  dispatch(importFetchedStatuses(statuses));
  dispatch(fetchRelationshipsFromStatuses(statuses));
}

// Current home/list history reconcile imports only inserted rows and does not
// call fetchRelationshipsFromStatuses. Re-run this after #882.
export function importHistoryFresh(dispatch, statuses, insertedIds) {
  const inserted = new Set((insertedIds || []).map(id => String(id)));
  const fresh = (statuses || []).filter(status => status && inserted.has(String(status.id)));

  if (fresh.length > 0) {
    dispatch(importFetchedStatuses(fresh));
  }

  return fresh.length;
}

export function placePrimary(dispatch, timeline, statuses) {
  dispatch({
    type: TIMELINE_EXPAND_SUCCESS,
    timeline,
    statuses,
    next: null,
    partial: false,
    isLoadingRecent: false,
    usePendingItems: false,
  });
}

export function countActions(actions) {
  return actions.reduce((counts, type) => {
    counts[type] = (counts[type] || 0) + 1;
    return counts;
  }, {});
}

export function displayContract(state) {
  const ids = state.get('statuses').keySeq().map(id => String(id)).sort().toArray();

  return {
    status_ids: ids,
    account_ids: state.get('accounts').keySeq().map(id => String(id)).sort().toArray(),
    relationship_ids: state.get('relationships').keySeq().filter(id => id !== 'updateCount').map(id => String(id)).sort().toArray(),
    timeline_ids: state.getIn(['timelines', 'home', 'items'], fromJS([])).map(id => String(id)).toArray(),
    rows: ids.map(id => {
      const status = state.getIn(['statuses', id]);

      return {
        id,
        content: status.get('content'),
        spoiler: status.get('spoiler_text') || '',
        account: String(status.get('account')),
        reblog: status.get('reblog') ? String(status.get('reblog')) : null,
        quote_id: status.get('quote_id') ? String(status.get('quote_id')) : null,
        poll: status.get('poll') ? String(status.get('poll')) : null,
        has_translation: Boolean(status.get('translation')),
        content_html: Boolean(status.get('contentHtml')),
      };
    }),
  };
}
