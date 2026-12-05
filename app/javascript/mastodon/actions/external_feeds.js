import api from '../api';
import { fetchRelationshipsSuccess } from './accounts';
import { importFetchedAccounts, importFetchedStatuses, importFilters } from './importer';
import { getHomeVisibilities } from '../selectors';
import {
  TIMELINE_EXTERNAL_CLEAR_VIEW,
  TIMELINE_EXTERNAL_RECONCILE,
  clearDeferredExternalReconnectsForTests,
} from './timelines';
import { MIX_EXTERNAL_RECONCILE } from './mix_timelines';
import { reconcileHeldExternalBoosts, resetExternalBoostReconcile } from './external_boosts';
import { plainMix } from '../mix/definition';
import { sourceKey } from '../mix/source';
import { normalizePage, previousStatusesForImport, resolveRequest, statusesForSharedImport, visibilityConstraints } from '../mix/adapter';
import { classifyStreamStatus } from '../mix/stream_adapters';
import { externalFeedSession, nextFeedOwner } from '../external_feeds/session';

export { nextFeedOwner };
import { applyExternalFeedControl } from '../external_player/session';
import {
  BATCHES_PER_CYCLE,
  BODY_BATCH,
  HISTORY_PAGE_SIZE,
  HISTORY_PAGES_PER_CYCLE,
  MEMBERSHIP_BATCH,
  SOFT_REAUDIT_INTERVAL_MS,
  budgetChunks,
  commitHistoryPage,
  ensureHistoryEntry,
  exhaustedTailSegment,
  expandSeededScope,
  freezeHistoryScope,
  nextHistoryTasks,
  noteExhaustedPage,
  parseControl,
  pendingExhaustedCursor,
  placeReconcileIds,
  planMembership,
  protectStatusBodies,
  responsePreservesDisplayed,
} from '../external_feeds/reconcile';

export const EXTERNAL_FEEDS_PERMITTED = 'EXTERNAL_FEEDS_PERMITTED';

const retries = new Map();
let capabilityTimer = null;
let visibilityHandler = null;

const httpClient = (getState) => {
  try {
    const client = api(getState);

    if (!client || typeof client.get !== 'function' || typeof client.post !== 'function') {
      return null;
    }

    return client;
  } catch (error) {
    return null;
  }
};

const uniqueIds = (lists) => {
  const seen = new Set();
  const ids = [];

  lists.forEach(list => {
    if (!list || !list.forEach) {
      return;
    }

    list.forEach(id => {
      if (!id || seen.has(id)) {
        return;
      }

      seen.add(id);
      ids.push(String(id));
    });
  });

  return ids;
};

const timelineHeldIds = (state, timeline) => {
  const split = state.getIn(['timelines', timeline, 'splitTimelineId']);

  return uniqueIds([
    state.getIn(['timelines', timeline, 'pendingItems']),
    state.getIn(['timelines', timeline, 'items']),
    split && state.getIn(['timelines', split, 'pendingItems']),
    split && state.getIn(['timelines', split, 'items']),
  ]);
};

const mixHeldIds = (state, columnKey, key) => uniqueIds([
  state.getIn(['mix_timelines', columnKey, 'sources', key, 'ids']),
  state.getIn(['mix_timelines', columnKey, 'live', key, 'statusIds']),
  state.getIn(['mix_timelines', columnKey, 'split', 'history', 'sources', key, 'ids']),
  state.getIn(['mix_timelines', columnKey, 'split', 'history', 'frozenLive', key, 'ids']),
]);

const permittedNow = (state) => state.getIn(['externalFeeds', 'permitted']) === true;

const findMix = (state, mixId) => (
  state.getIn(['settings', 'mixes']) && state.getIn(['settings', 'mixes']).find(item => item && item.get('id') === String(mixId))
);

const scheduleRetry = (dispatch, key, token, stamp) => {
  if (!externalFeedSession.isOpen(key, token) || !stamp) {
    return;
  }

  const existing = retries.get(key);

  if (existing && existing.token === token && existing.stamp === stamp) {
    return;
  }

  const timer = setTimeout(() => {
    const current = retries.get(key);

    if (!current || current.timer !== timer) {
      return;
    }

    retries.delete(key);

    if (!externalFeedSession.isOpen(key, token) || externalFeedSession.passStamp(key, token) !== stamp) {
      return;
    }

    dispatch(runExternalReconcile(key, token));
  }, 2000);

  retries.set(key, { timer, token, stamp });
};

const clearRetry = (key, stamp) => {
  const current = retries.get(key);

  if (!current || (stamp && current.stamp !== stamp)) {
    return;
  }

  clearTimeout(current.timer);

  if (retries.get(key) === current) {
    retries.delete(key);
  }
};

export function openExternalFeedView (key, meta) {
  return (dispatch) => {
    const existing = externalFeedSession.openViews().find(view => view.key === key);
    const token = externalFeedSession.open(key, meta);
    const joined = !!(existing && existing.token === token);

    if (!joined) {
      clearRetry(key);
      dispatch(runExternalReconcile(key, token));
    }

    return token;
  };
}

export function closeExternalFeedView (key, token, owner) {
  return () => {
    const result = externalFeedSession.close(key, token, owner);

    // A token or lease that does not own the live view must not clear its retry.
    if (result === 'closed') {
      clearRetry(key);
    }
  };
}

export function noteExternalFeedOutage (spec) {
  externalFeedSession.noteOutage(spec || {});
}

export function externalFeedOutagePending (key) {
  return externalFeedSession.outagePending(key);
}

export function invalidateExternalFeedView (key) {
  return () => {
    externalFeedSession.invalidate(key);
  };
}

const clearExternalFeedTimers = () => {
  retries.forEach(record => clearTimeout(record && record.timer));
  retries.clear();

  if (capabilityTimer) {
    clearTimeout(capabilityTimer);
    capabilityTimer = null;
  }
};

export function resetExternalFeedSession () {
  clearExternalFeedTimers();
  resetExternalBoostReconcile();
  externalFeedSession.dispose();
}

export function discardExternalFeedSessionForTests () {
  clearExternalFeedTimers();
  clearDeferredExternalReconnectsForTests();
  externalFeedSession.resetForTests();

  if (visibilityHandler && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', visibilityHandler);
  }

  visibilityHandler = null;
  bindExternalFeedVisibility.bound = false;
}

export function receiveExternalFeedChanged (payload) {
  return (dispatch) => {
    const parsed = parseControl(payload);

    if (!parsed.ok) {
      return;
    }

    externalFeedSession.noteControl(parsed);
    applyExternalFeedControl(parsed);

    if (parsed.reason === 'list_removed') {
      parsed.targets.forEach(target => {
        if (target.type !== 'list') {
          return;
        }

        dispatch({ type: TIMELINE_EXTERNAL_CLEAR_VIEW, timeline: `list:${target.id}` });
        dispatch(clearMixList(target.id));
      });
    }

    externalFeedSession.matchingViews(parsed.targets).forEach(view => {
      dispatch(runExternalReconcile(view.key, view.token));
    });
  };
}

const scheduleCapabilityRetry = (dispatch) => {
  if (capabilityTimer) {
    return;
  }

  capabilityTimer = setTimeout(() => {
    capabilityTimer = null;
    dispatch(refreshExternalFeedCapability());
  }, 2000);
};

export function refreshExternalFeedCapability () {
  return (dispatch, getState) => {
    const client = httpClient(getState);

    if (!client) {
      return Promise.resolve();
    }

    const marker = externalFeedSession.capabilityMarker();

    return client.get('/api/v1/timelines/external_feed_capability').then(response => {
      if (!externalFeedSession.capabilityCurrent(marker)) {
        return;
      }

      const permitted = !!(response && response.data && response.data.permitted === true);
      const previous = permittedNow(getState());

      if (permitted === previous) {
        return;
      }

      externalFeedSession.bumpCapability();
      dispatch({ type: EXTERNAL_FEEDS_PERMITTED, permitted });
      externalFeedSession.openViews().forEach(view => externalFeedSession.invalidate(view.key));
      dispatch(reconcileOpenExternalViews());
    }).catch(error => {
      const status = error && error.response && error.response.status;

      if (status === 429) {
        scheduleCapabilityRetry(dispatch);
      }
    });
  };
}

export function reconcileOpenExternalViews () {
  return (dispatch) => {
    externalFeedSession.openViews().forEach(view => {
      dispatch(runExternalReconcile(view.key, view.token));
    });
  };
}

// Soft resumes continue the open pass. `recheck` (reconnect, long-hidden tab)
// and the first disconnect fallback may start a new one. A running pass is not
// aborted by a soft or fallback trigger.
export function resumeExternalFeedViews (spec = {}) {
  return (dispatch) => {
    const open = externalFeedSession.openViews();
    const chosen = new Map();
    const cause = spec.cause || 'soft';

    if (!spec.keys && !spec.targets) {
      open.forEach(view => chosen.set(view.key, view));
    } else {
      if (spec.targets) {
        externalFeedSession.matchingViews(spec.targets).forEach(view => chosen.set(view.key, view));
      }

      (spec.keys || []).forEach(key => {
        const view = open.find(item => item.key === key);

        if (view) {
          chosen.set(view.key, view);
        }
      });
    }

    chosen.forEach(view => {
      const decision = externalFeedSession.requestPass(view.key, cause);

      if (decision === 'start') {
        dispatch(runExternalReconcile(view.key, view.token));
      }
    });
  };
}

export function reconcileExternalFeedView (key) {
  return (dispatch) => {
    const view = externalFeedSession.openViews().find(item => item.key === key);

    if (view) {
      dispatch(runExternalReconcile(view.key, view.token));
    }
  };
}

export function noteExternalStatusStream (id) {
  if (id === undefined || id === null || id === '') {
    return;
  }

  externalFeedSession.noteStatus(id);
}

function clearMixList (listId) {
  return (dispatch, getState) => {
    const columns = getState().get('mix_timelines');

    if (!columns) {
      return;
    }

    columns.forEach((column, columnKey) => {
      const mix = findMix(getState(), column.get('mixId'));
      const plain = plainMix(mix);

      if (!plain) {
        return;
      }

      plain.sources.forEach(source => {
        if (source.type !== 'list' || String(source.id) !== String(listId)) {
          return;
        }

        dispatch({
          type: MIX_EXTERNAL_RECONCILE,
          columnKey,
          sourceKey: sourceKey(source),
          sessionId: column.get('sessionId'),
          definitionFingerprint: column.get('definitionFingerprint'),
          clear: true,
        });
      });
    });
  };
}

const halted = () => ({ retry: false, settled: false });

const passStampOf = (snapshot) => (
  snapshot ? `${snapshot.token}:${snapshot.membershipEpoch}:${snapshot.capabilityEpoch}:${snapshot.passEpoch}` : null
);

const unfinished = (snapshot) => ({ retry: true, settled: false, stamp: passStampOf(snapshot) });

const accountedMembership = (chunk, planned) => {
  const accounted = new Set(planned.checkedIds.concat(planned.staleIds).map(id => String(id)));

  return chunk.every(id => accounted.has(String(id)));
};

const rowsForChunk = (rows, chunk) => {
  const requested = new Set((chunk || []).map(id => String(id)));

  return (rows || []).filter(row => row && requested.has(String(row.id)));
};

const timelinePage = (data) => {
  if (Array.isArray(data)) {
    return data;
  }

  if (data && Array.isArray(data.statuses)) {
    return data.statuses;
  }

  return null;
};

const retainHistoryScopes = (progress, scopes) => {
  const keep = new Set(scopes);

  Object.keys(progress.history).forEach(key => {
    if (!keep.has(key)) {
      delete progress.history[key];
    }
  });
};

function runExternalReconcile (key, token) {
  return async (dispatch, getState) => {
    if (!externalFeedSession.claim(key, token)) {
      return;
    }

    clearRetry(key);

    const claimedStamp = externalFeedSession.passStamp(key, token);
    let outcome = halted();

    try {
      outcome = await reconcileKey(dispatch, getState, key, token) || halted();
    } catch (error) {
      const status = error && error.response && error.response.status;

      // Axios rejects a normal 429. Retry only while this claim's pass is still current.
      if (status === 429 && claimedStamp && externalFeedSession.passStamp(key, token) === claimedStamp) {
        outcome = { retry: true, settled: false, stamp: claimedStamp };
      }
    } finally {
      const finished = externalFeedSession.finish(key, token);

      if (!finished || !finished.current) {
        return;
      }

      if (outcome.settled && outcome.stamp) {
        externalFeedSession.noteSettled(key, token, outcome.stamp);
        clearRetry(key, outcome.stamp);
      }

      if (finished.again) {
        dispatch(runExternalReconcile(key, token));
      } else if (outcome.retry) {
        scheduleRetry(dispatch, key, token, outcome.stamp);
      }
    }
  };
}

async function reconcileKey (dispatch, getState, key, token) {
  if (key === 'home') {
    return reconcileTimeline(dispatch, getState, { key, token, timeline: 'home', source: 'home', context: () => ({ visibilities: getHomeVisibilities(getState()) }) });
  }

  if (key.indexOf('list:') === 0) {
    const id = key.slice(5);

    return reconcileTimeline(dispatch, getState, {
      key,
      token,
      timeline: key,
      source: 'list',
      context: () => ({ id }),
      path: `/api/v1/timelines/list/${id}`,
      params: () => ({}),
    });
  }

  if (key.indexOf('mix:') === 0) {
    return reconcileMix(dispatch, getState, key, token);
  }

  return halted();
}

function liveSnapshot (getState, key, ids) {
  const state = getState();

  return {
    permitted: permittedNow(state),
    visibilitiesKey: key === 'home' ? getHomeVisibilities(state).join(',') : '',
    statusEpochs: externalFeedSession.statusEpochsFor(ids),
  };
}

const uncheckedIds = (ids, checked) => (ids || []).filter(id => id && !checked.has(String(id)));

const listOf = (value) => {
  if (!value) {
    return [];
  }

  if (typeof value.toArray === 'function') {
    return value.toArray();
  }

  return Array.isArray(value) ? value : [];
};

const freshStatuses = (statuses, marker) => (statuses || []).filter(status => {
  const id = status && status.id;

  return id && !externalFeedSession.statusMovedSince(id, marker);
});

const markIds = (checked, ids) => {
  (ids || []).forEach(id => checked.add(String(id)));
};

const retainBodyChecked = (progress, keepIds) => {
  const keep = new Set((keepIds || []).map(id => String(id)));

  progress.bodyChecked.forEach(id => {
    if (!keep.has(id)) {
      progress.bodyChecked.delete(id);
    }
  });
};

const mixConstraints = (getState) => ({
  externalFeedsPermitted: permittedNow(getState()),
});

const responseRequestsRetry = (response) => {
  const status = response && response.status;

  return status === 429 || status === 206;
};

function stillCurrent (getState, snapshot, key) {
  const gate = externalFeedSession.accept(snapshot);

  if (!gate.ok) {
    return null;
  }

  const live = liveSnapshot(getState, key, []);

  if (live.permitted !== snapshot.permitted || live.visibilitiesKey !== snapshot.visibilitiesKey) {
    return null;
  }

  return gate;
}

async function reconcileTimeline (dispatch, getState, spec) {
  const ids = timelineHeldIds(getState(), spec.timeline);
  const context = spec.context();
  const base = liveSnapshot(getState, spec.key, ids);
  const snapshot = externalFeedSession.snapshot(spec.key, spec.token, base);
  const progress = externalFeedSession.progress(spec.key, spec.token);

  if (!snapshot || !progress) {
    return halted();
  }

  const client = httpClient(getState);

  if (!client) {
    return halted();
  }

  let retry = false;

  if (!progress.membershipPlan) {
    progress.membershipPlan = ids.map(id => String(id));
    timelineRanges(getState(), spec.timeline).forEach(range => {
      freezeHistoryScope(ensureHistoryEntry(progress.history, range.scope), range.items);
    });
  }

  const heldNow = new Set(ids.map(id => String(id)));

  progress.membershipChecked.forEach(id => {
    if (!heldNow.has(id)) {
      progress.membershipChecked.delete(id);
    }
  });

  const bodyKeep = progress.membershipPlan.filter(id => heldNow.has(id) && getState().getIn(['statuses', id, 'visibility']) === 'external');

  retainBodyChecked(progress, bodyKeep);

  const todo = progress.membershipPlan.filter(id => heldNow.has(id) && !progress.membershipChecked.has(id));
  const membership = budgetChunks(todo, MEMBERSHIP_BATCH, BATCHES_PER_CYCLE);

  if (membership.remaining) {
    retry = true;
  }

  for (let index = 0; index < membership.chunks.length; index += 1) {
    const chunk = membership.chunks[index];
    const response = await client.post('/api/v1/timelines/membership', {
      version: 1,
      source: spec.source,
      context,
      ids: chunk,
    });

    if (responseRequestsRetry(response)) {
      return unfinished(snapshot);
    }

    if (responsePreservesDisplayed(response && response.status)) {
      return halted();
    }

    const gate = stillCurrent(getState, snapshot, spec.key);
    const current = gate && externalFeedSession.progress(spec.key, spec.token);

    if (!gate || !current) {
      return halted();
    }

    const body = response.data || {};

    if (body.outcome !== 'complete' && body.outcome !== 'partial') {
      return halted();
    }

    const planned = planMembership({
      rows: rowsForChunk(body.results, chunk),
      movedSince: (id) => externalFeedSession.statusMovedSince(id, snapshot.streamClock),
    });

    if (planned.removeIds.length) {
      dispatch({
        type: TIMELINE_EXTERNAL_RECONCILE,
        timeline: spec.timeline,
        removeIds: planned.removeIds,
        insertIds: [],
      });
    }

    markIds(current.membershipChecked, planned.checkedIds);

    if (!accountedMembership(chunk, planned)) {
      return halted();
    }

    if (planned.staleIds.length) {
      retry = true;
    }
  }

  const bodies = await refreshBodies(dispatch, getState, client, timelineHeldIds(getState(), spec.timeline), snapshot, spec.key, progress, progress.membershipPlan);

  if (bodies.stop) {
    return halted();
  }

  if (bodies.halt) {
    return unfinished(snapshot);
  }

  if (bodies.retry) {
    retry = true;
  }

  const history = (spec.source === 'list' || snapshot.permitted)
    ? await fillTimeline(dispatch, getState, client, spec, snapshot, progress)
    : { stop: false, retry: false };

  if (history.stop) {
    return halted();
  }

  if (history.retry) {
    retry = true;
  }

  return {
    retry,
    settled: !retry,
    stamp: passStampOf(snapshot),
  };
}

async function refreshBodies (dispatch, getState, client, ids, snapshot, key, progress, allowedIds) {
  const current = externalFeedSession.progress(key, snapshot.token) || progress;

  if (!current) {
    return { stop: true, retry: false };
  }

  const allowed = allowedIds ? new Set(allowedIds.map(id => String(id))) : null;
  const externalIds = (ids || []).filter(id => {
    if (allowed && !allowed.has(String(id))) {
      return false;
    }

    return getState().getIn(['statuses', id, 'visibility']) === 'external';
  });
  const plan = budgetChunks(uncheckedIds(externalIds, current.bodyChecked), BODY_BATCH, BATCHES_PER_CYCLE);
  let retry = plan.remaining;

  for (let index = 0; index < plan.chunks.length; index += 1) {
    const chunk = plan.chunks[index];
    const response = await client.get('/api/v1/statuses', { params: { id: chunk } });

    if (responseRequestsRetry(response)) {
      return { stop: false, retry: true, halt: true };
    }

    if (responsePreservesDisplayed(response && response.status)) {
      return { stop: true, retry: false };
    }

    const gate = stillCurrent(getState, snapshot, key);
    const live = gate && externalFeedSession.progress(key, snapshot.token);

    if (!gate || !live) {
      return { stop: true, retry: false };
    }

    if (!Array.isArray(response.data)) {
      return { stop: true, retry: false };
    }

    const statuses = response.data;
    const fresh = freshStatuses(statuses, snapshot.streamClock);
    const stable = chunk.filter(id => !externalFeedSession.statusMovedSince(id, snapshot.streamClock));

    if (fresh.length) {
      dispatch(importFetchedStatuses(fresh));
    }

    markIds(live.bodyChecked, stable);

    if (stable.length !== chunk.length) {
      retry = true;
    }
  }

  return { stop: false, retry };
}

function timelineRanges (state, timeline) {
  const ranges = [{
    side: 'live',
    scope: 'live',
    timeline,
    items: listOf(state.getIn(['timelines', timeline, 'items'])),
    exhausted: state.getIn(['timelines', timeline, 'hasMore']) === false,
  }];
  const split = state.getIn(['timelines', timeline, 'splitTimelineId']);

  if (split) {
    ranges.push({
      side: 'history',
      scope: `history:${split}`,
      splitId: split,
      timeline: split,
      items: listOf(state.getIn(['timelines', split, 'items'])),
      exhausted: state.getIn(['timelines', split, 'hasMore']) === false,
    });
  }

  return ranges;
}

const timelineSplitCurrent = (getState, spec, range) => {
  if (!range || range.side !== 'history') {
    return true;
  }

  return getState().getIn(['timelines', spec.timeline, 'splitTimelineId']) === range.splitId;
};

async function loadExhaustedTimelineTail (dispatch, getState, client, spec, snapshot, progress, range, pages) {
  if (!timelineSplitCurrent(getState, spec, range)) {
    return { pages, retry: true, stop: false };
  }

  if (getState().getIn(['timelines', range.timeline, 'hasMore']) !== false) {
    return { pages, retry: false, stop: false };
  }

  const items = listOf(getState().getIn(['timelines', range.timeline, 'items']));
  const tail = exhaustedTailSegment(items);
  const entry = ensureHistoryEntry(progress.history, range.scope);
  const cursorId = tail && pendingExhaustedCursor(entry, tail.oldest);

  if (!cursorId) {
    return { pages, retry: false, stop: false };
  }

  if (pages >= HISTORY_PAGES_PER_CYCLE) {
    return { pages, retry: true, stop: false };
  }

  const path = spec.path || '/api/v1/timelines/home';
  const params = spec.params ? spec.params() : { visibilities: getHomeVisibilities(getState()) };
  const response = await client.get(path, { params: { ...params, limit: HISTORY_PAGE_SIZE, max_id: cursorId } });

  pages += 1;

  if (response && responseRequestsRetry(response)) {
    return { pages, retry: true, stop: false };
  }

  if (!response || responsePreservesDisplayed(response.status)) {
    return { pages, retry: false, stop: true };
  }

  const gate = stillCurrent(getState, snapshot, spec.key);
  const live = gate && externalFeedSession.progress(spec.key, spec.token);

  if (!gate || !live || !timelineSplitCurrent(getState, spec, range)) {
    return { pages, retry: false, stop: !gate || !live };
  }

  const statuses = timelinePage(response.data);

  if (!statuses) {
    return { pages, retry: false, stop: true };
  }

  const currentItems = listOf(getState().getIn(['timelines', range.timeline, 'items']));
  const gated = freshStatuses(statuses, snapshot.streamClock);
  const placed = placeReconcileIds(currentItems, gated.map(status => status.id), { extendExhaustedTail: true });
  const inserted = new Set(placed.inserted);
  const fresh = gated.filter(status => inserted.has(String(status.id)));

  if (fresh.length) {
    dispatch(importFetchedStatuses(fresh));
    dispatch({
      type: TIMELINE_EXTERNAL_RECONCILE,
      timeline: range.timeline,
      removeIds: [],
      insertIds: placed.inserted,
      extendExhaustedTail: true,
    });
  }

  const liveEntry = ensureHistoryEntry(live.history, range.scope);
  const more = noteExhaustedPage(liveEntry, cursorId, statuses, HISTORY_PAGE_SIZE);

  return { pages, retry: more, stop: false };
}

async function fillTimeline (dispatch, getState, client, spec, snapshot, progress) {
  const path = spec.path || '/api/v1/timelines/home';
  const params = spec.params ? spec.params() : { visibilities: getHomeVisibilities(getState()) };
  const ranges = timelineRanges(getState(), spec.timeline);

  retainHistoryScopes(progress, ranges.map(range => range.scope));

  let pages = 0;
  let retry = false;

  for (let rangeIndex = 0; rangeIndex < ranges.length; rangeIndex += 1) {
    const range = ranges[rangeIndex];
    const tailPage = await loadExhaustedTimelineTail(dispatch, getState, client, spec, snapshot, progress, range, pages);

    pages = tailPage.pages;

    if (tailPage.stop) {
      return { stop: true, retry: false };
    }

    if (tailPage.retry) {
      retry = true;
    }

    if (!timelineSplitCurrent(getState, spec, range)) {
      retry = true;
      continue;
    }

    const entry = ensureHistoryEntry(progress.history, range.scope);

    if (!entry.frozen) {
      freezeHistoryScope(entry, range.items);
    }

    const tasks = nextHistoryTasks(entry, range.items);

    for (let taskIndex = 0; taskIndex < tasks.length; taskIndex += 1) {
      const task = tasks[taskIndex];

      if (!timelineSplitCurrent(getState, spec, range)) {
        retry = true;
        break;
      }

      if (pages >= HISTORY_PAGES_PER_CYCLE) {
        retry = true;
        continue;
      }

      const query = { ...params, limit: HISTORY_PAGE_SIZE };

      if (task.cursor) {
        query.max_id = task.cursor;
      }

      const response = await client.get(path, { params: query });

      pages += 1;

      if (response && responseRequestsRetry(response)) {
        return { stop: false, retry: true };
      }

      if (!response || responsePreservesDisplayed(response.status)) {
        return { stop: true, retry: false };
      }

      const gate = stillCurrent(getState, snapshot, spec.key);
      const live = gate && externalFeedSession.progress(spec.key, spec.token);

      if (!gate || !live) {
        return { stop: true, retry: false };
      }

      if (!timelineSplitCurrent(getState, spec, range)) {
        retry = true;
        break;
      }

      const statuses = timelinePage(response.data);

      if (!statuses) {
        return { stop: true, retry: false };
      }
      const currentItems = listOf(getState().getIn(['timelines', range.timeline, 'items']));
      const gated = freshStatuses(statuses, snapshot.streamClock);
      const placed = placeReconcileIds(currentItems, gated.map(status => status.id), { seed: task.kind === 'empty' });
      const inserted = new Set(placed.inserted);
      const fresh = gated.filter(status => inserted.has(String(status.id)));

      if (fresh.length) {
        dispatch(importFetchedStatuses(fresh));
        dispatch({
          type: TIMELINE_EXTERNAL_RECONCILE,
          timeline: range.timeline,
          removeIds: [],
          insertIds: placed.inserted,
          seed: task.kind === 'empty',
        });
      }

      const liveEntry = ensureHistoryEntry(live.history, range.scope);
      const committed = commitHistoryPage(liveEntry, task, statuses, HISTORY_PAGE_SIZE);
      const afterItems = listOf(getState().getIn(['timelines', range.timeline, 'items']));

      if (committed.expandSeed && expandSeededScope(liveEntry, afterItems)) {
        retry = true;
      }

      if (committed.retry || nextHistoryTasks(liveEntry, afterItems).length) {
        retry = true;
      }
    }
  }

  return { stop: false, retry };
}

const mixSourceTag = (sourceKeyValue, id) => `${sourceKeyValue}\n${id}`;

function mixRanges (state, columnKey, keyForSource) {
  const splitId = state.getIn(['mix_timelines', columnKey, 'split', 'id']);
  const ranges = [{
    side: 'live',
    scope: `${keyForSource}:live`,
    splitId: null,
    items: listOf(state.getIn(['mix_timelines', columnKey, 'sources', keyForSource, 'ids'])),
  }];
  const history = state.getIn(['mix_timelines', columnKey, 'split', 'history', 'sources', keyForSource, 'ids']);

  if (history) {
    ranges.push({
      side: 'history',
      scope: splitId ? `${keyForSource}:history:${splitId}` : `${keyForSource}:history:none`,
      splitId: splitId || null,
      items: listOf(history),
    });
  }

  return ranges;
}

const mixSplitCurrent = (getState, columnKey, range) => {
  if (!range || range.side !== 'history') {
    return true;
  }

  return getState().getIn(['mix_timelines', columnKey, 'split', 'id']) === range.splitId;
};

function mixColumnCurrent (getState, columnKey, snapshot) {
  const columnNow = getState().getIn(['mix_timelines', columnKey]);

  if (!columnNow || columnNow.get('sessionId') !== snapshot.sessionId || columnNow.get('definitionFingerprint') !== snapshot.definitionFingerprint) {
    return false;
  }

  return externalFeedSession.accept(snapshot).ok;
}

async function reconcileMix (dispatch, getState, key, token) {
  const columnKey = key.slice(4);
  const column = getState().getIn(['mix_timelines', columnKey]);

  if (!column) {
    return halted();
  }

  const mix = findMix(getState(), column.get('mixId'));
  const plain = plainMix(mix);
  const client = httpClient(getState);
  const progress = externalFeedSession.progress(key, token);
  const opened = externalFeedSession.snapshot(key, token, {});

  if (!plain || !client || !progress || !opened) {
    return halted();
  }

  let retry = false;
  let pages = 0;
  const bodyKeep = [];
  const historyScopes = [];

  plain.sources.forEach(source => {
    if (source.type !== 'home' && source.type !== 'list') {
      return;
    }

    const keyForSource = sourceKey(source);
    const ids = mixHeldIds(getState(), columnKey, keyForSource);

    if (!progress.membershipPlans) {
      progress.membershipPlans = {};
    }

    if (!progress.membershipPlans[keyForSource]) {
      progress.membershipPlans[keyForSource] = ids.map(id => String(id));
      mixRanges(getState(), columnKey, keyForSource).forEach(range => {
        freezeHistoryScope(ensureHistoryEntry(progress.history, range.scope), range.items);
      });
    }

    const held = new Set(ids.map(id => String(id)));

    progress.membershipPlans[keyForSource].forEach(id => {
      if (held.has(id) && getState().getIn(['statuses', id, 'visibility']) === 'external') {
        bodyKeep.push(id);
      }
    });
    mixRanges(getState(), columnKey, keyForSource).forEach(range => {
      historyScopes.push(range.scope);
    });
  });
  retainBodyChecked(progress, bodyKeep);
  retainHistoryScopes(progress, historyScopes);

  for (let index = 0; index < plain.sources.length; index += 1) {
    const source = plain.sources[index];

    if (source.type !== 'home' && source.type !== 'list') {
      continue;
    }

    const request = resolveRequest(source, null, mixConstraints(getState));

    if (!request.ok) {
      continue;
    }

    const keyForSource = sourceKey(source);
    const ids = mixHeldIds(getState(), columnKey, keyForSource);
    const asksExternal = source.type === 'list' || (request.params.visibilities || []).indexOf('external') !== -1;
    const context = source.type === 'home'
      ? { visibilities: request.params.visibilities }
      : { id: String(source.id) };

    if (!progress.membershipPlans) {
      progress.membershipPlans = {};
    }

    if (!progress.membershipPlans[keyForSource]) {
      progress.membershipPlans[keyForSource] = ids.map(id => String(id));
      mixRanges(getState(), columnKey, keyForSource).forEach(range => {
        freezeHistoryScope(ensureHistoryEntry(progress.history, range.scope), range.items);
      });
    }

    const planIds = progress.membershipPlans[keyForSource];
    const held = new Set(ids.map(id => String(id)));
    const prefix = `${keyForSource}\n`;

    progress.membershipChecked.forEach(tag => {
      if (tag.indexOf(prefix) !== 0) {
        return;
      }

      if (!held.has(tag.slice(prefix.length))) {
        progress.membershipChecked.delete(tag);
      }
    });

    const pendingMembership = planIds.filter(id => held.has(id) && !progress.membershipChecked.has(mixSourceTag(keyForSource, id)));
    const snapshot = externalFeedSession.snapshot(key, token, {
      permitted: permittedNow(getState()) && asksExternal,
      sessionId: column.get('sessionId'),
      definitionFingerprint: column.get('definitionFingerprint'),
      statusEpochs: externalFeedSession.statusEpochsFor(ids),
    });

    if (!snapshot) {
      return halted();
    }

    const membership = budgetChunks(pendingMembership, MEMBERSHIP_BATCH, BATCHES_PER_CYCLE);

    if (membership.remaining) {
      retry = true;
    }

    for (let chunkIndex = 0; chunkIndex < membership.chunks.length; chunkIndex += 1) {
      const chunk = membership.chunks[chunkIndex];
      const response = await client.post('/api/v1/timelines/membership', {
        version: 1,
        source: source.type,
        context,
        ids: chunk,
      });

      if (responseRequestsRetry(response)) {
        return unfinished(snapshot);
      }

      if (responsePreservesDisplayed(response && response.status)) {
        return halted();
      }

      if (!mixColumnCurrent(getState, columnKey, snapshot)) {
        return halted();
      }

      const live = externalFeedSession.progress(key, token);

      if (!live) {
        return halted();
      }

      const body = response.data || {};

      if (body.outcome !== 'complete' && body.outcome !== 'partial') {
        return halted();
      }

      const planned = planMembership({
        rows: rowsForChunk(body.results, chunk),
        movedSince: (id) => externalFeedSession.statusMovedSince(id, snapshot.streamClock),
      });

      if (planned.staleIds.length) {
        retry = true;
      }

      if (planned.removeIds.length) {
        dispatch({
          type: MIX_EXTERNAL_RECONCILE,
          columnKey,
          sourceKey: keyForSource,
          sessionId: snapshot.sessionId,
          definitionFingerprint: snapshot.definitionFingerprint,
          removeIds: planned.removeIds,
        });
      }

      markIds(live.membershipChecked, planned.checkedIds.map(id => mixSourceTag(keyForSource, id)));

      if (!accountedMembership(chunk, planned)) {
        return halted();
      }
    }

    const bodies = await refreshBodies(dispatch, getState, client, mixHeldIds(getState(), columnKey, keyForSource), snapshot, key, progress, planIds);

    if (bodies.stop) {
      return halted();
    }

    if (bodies.halt) {
      return unfinished(snapshot);
    }

    if (bodies.retry) {
      retry = true;
    }

    if (asksExternal) {
      const filled = await fillMixSource(dispatch, getState, client, columnKey, source, keyForSource, snapshot, progress, () => {
        pages += 1;
        return pages <= HISTORY_PAGES_PER_CYCLE;
      });

      if (filled.stop) {
        return halted();
      }

      if (filled.retry) {
        retry = true;
      }
    }
  }

  return {
    retry,
    settled: !retry,
    stamp: passStampOf(opened),
  };
}

const mixPaneSource = (getState, columnKey, keyForSource, side) => (
  side === 'history'
    ? getState().getIn(['mix_timelines', columnKey, 'split', 'history', 'sources', keyForSource])
    : getState().getIn(['mix_timelines', columnKey, 'sources', keyForSource])
);

const paneExhausted = (sourceState) => !!(
  sourceState && sourceState.get('hasMore') === false && !sourceState.get('gap') && !sourceState.get('partial')
);

// Compact pages name accounts and boosted or quoted posts by id. Store those
// rows with the same protection as an ordinary mix history page.
const storeMixPage = (dispatch, getState, snapshot, page, gated, placed, columnKey, sourceKey, rangeSide, splitId, seed) => {
  const movedSince = (id) => externalFeedSession.statusMovedSince(id, snapshot.streamClock);
  const references = protectStatusBodies(page.referencedStatuses, movedSince);
  const inserted = new Set(placed.inserted);
  const fresh = gated.filter(status => status && inserted.has(String(status.id)));
  const bodies = references.concat(fresh);

  if (page.accounts.length) {
    dispatch(importFetchedAccounts(page.accounts));
  }

  if (page.relationships.length) {
    dispatch(fetchRelationshipsSuccess(page.relationships));
  }

  if (page.filters.length) {
    dispatch(importFilters(page.filters));
  }

  if (bodies.length) {
    const previous = previousStatusesForImport(getState().get('statuses'), bodies);

    dispatch(importFetchedStatuses(statusesForSharedImport(bodies, previous)));
  }

  if (fresh.length) {
    const filterResults = {};

    fresh.forEach(status => {
      filterResults[status.id] = page.filterResults[status.id] || [];
    });
    dispatch({
      type: MIX_EXTERNAL_RECONCILE,
      columnKey,
      sourceKey,
      sessionId: snapshot.sessionId,
      definitionFingerprint: snapshot.definitionFingerprint,
      removeIds: [],
      insertIds: placed.inserted,
      seed: seed === true,
      range: { side: rangeSide, splitId },
      filterResults,
    });
  }
};

async function loadExhaustedMixTail (dispatch, getState, client, columnKey, source, keyForSource, snapshot, progress, takePage) {
  const ranges = mixRanges(getState(), columnKey, keyForSource);
  let retry = false;

  for (let rangeIndex = 0; rangeIndex < ranges.length; rangeIndex += 1) {
    const range = ranges[rangeIndex];
    const sourceState = mixPaneSource(getState, columnKey, keyForSource, range.side);

    if (!paneExhausted(sourceState)) {
      continue;
    }

    const tail = exhaustedTailSegment(listOf(sourceState.get('ids')));

    if (!tail) {
      continue;
    }

    if (range.side === 'history' && !range.splitId) {
      continue;
    }

    if (!mixSplitCurrent(getState, columnKey, range)) {
      retry = true;
      continue;
    }

    const scope = range.scope;
    const entry = ensureHistoryEntry(progress.history, scope);
    const cursorId = pendingExhaustedCursor(entry, tail.oldest);

    if (!cursorId) {
      continue;
    }

    if (!takePage()) {
      return { retry: true, stop: false };
    }

    const request = resolveRequest(source, cursorId, mixConstraints(getState));

    if (!request.ok) {
      continue;
    }

    const response = await client.get(request.path, { params: { ...request.params, limit: HISTORY_PAGE_SIZE } });

    if (response && responseRequestsRetry(response)) {
      return { retry: true, stop: false };
    }

    if (!response || responsePreservesDisplayed(response.status)) {
      return { retry: false, stop: true };
    }

    if (!mixColumnCurrent(getState, columnKey, snapshot)) {
      return { retry: false, stop: true };
    }

    const live = externalFeedSession.progress(snapshot.key, snapshot.token);

    if (!live) {
      return { retry: false, stop: true };
    }

    if (!mixSplitCurrent(getState, columnKey, range)) {
      retry = true;
      continue;
    }

    const page = normalizePage({ status: response.status, data: response.data, path: request.path });

    if (!page.ok) {
      return { retry: false, stop: true };
    }

    const flags = visibilityConstraints(mixConstraints(getState));
    const me = getState().getIn(['meta', 'me']);
    const movedSince = (id) => externalFeedSession.statusMovedSince(id, snapshot.streamClock);
    const visible = page.statuses.filter(status => classifyStreamStatus(source, status, {
      me,
      constraints: flags,
      delivered: source.type === 'list',
    }) === 'accept');
    const gated = protectStatusBodies(visible, movedSince);
    const items = range.side === 'history'
      ? listOf(getState().getIn(['mix_timelines', columnKey, 'split', 'history', 'sources', keyForSource, 'ids']))
      : listOf(getState().getIn(['mix_timelines', columnKey, 'sources', keyForSource, 'ids']));
    const placed = placeReconcileIds(items, gated.map(status => status.id), { extendExhaustedTail: true });

    storeMixPage(dispatch, getState, snapshot, page, gated, placed, columnKey, keyForSource, range.side, range.splitId, false);

    const liveEntry = ensureHistoryEntry(live.history, scope);

    if (noteExhaustedPage(liveEntry, cursorId, page.statuses, HISTORY_PAGE_SIZE)) {
      retry = true;
    }
  }

  return { retry, stop: false };
}

async function fillMixSource (dispatch, getState, client, columnKey, source, keyForSource, snapshot, progress, takePage) {
  const ranges = mixRanges(getState(), columnKey, keyForSource);
  let retry = false;

  const tailPage = await loadExhaustedMixTail(dispatch, getState, client, columnKey, source, keyForSource, snapshot, progress, takePage);

  if (tailPage.stop) {
    return { stop: true, retry: false };
  }

  if (tailPage.retry) {
    retry = true;
  }

  for (let rangeIndex = 0; rangeIndex < ranges.length; rangeIndex += 1) {
    const range = ranges[rangeIndex];

    if (!mixSplitCurrent(getState, columnKey, range)) {
      retry = true;
      continue;
    }

    const scope = range.scope;
    const entry = ensureHistoryEntry(progress.history, scope);

    if (!entry.frozen) {
      freezeHistoryScope(entry, range.items);
    }

    const tasks = nextHistoryTasks(entry, range.items);

    for (let taskIndex = 0; taskIndex < tasks.length; taskIndex += 1) {
      const task = tasks[taskIndex];

      if (!takePage()) {
        retry = true;
        continue;
      }

      const request = resolveRequest(source, task.cursor, mixConstraints(getState));

      if (!request.ok) {
        return { stop: true, retry: false };
      }

      const response = await client.get(request.path, { params: { ...request.params, limit: HISTORY_PAGE_SIZE } });

      if (response && responseRequestsRetry(response)) {
        return { stop: false, retry: true };
      }

      if (!response || responsePreservesDisplayed(response.status)) {
        return { stop: true, retry: false };
      }

      if (!mixColumnCurrent(getState, columnKey, snapshot)) {
        return { stop: true, retry: false };
      }

      const live = externalFeedSession.progress(snapshot.key, snapshot.token);

      if (!live) {
        return { stop: true, retry: false };
      }

      if (!mixSplitCurrent(getState, columnKey, range)) {
        retry = true;
        break;
      }

      const page = normalizePage({
        status: response.status,
        data: response.data,
        path: request.path,
      });

      if (!page.ok) {
        return { stop: true, retry: false };
      }

      const flags = visibilityConstraints(mixConstraints(getState));
      const me = getState().getIn(['meta', 'me']);
      const movedSince = (id) => externalFeedSession.statusMovedSince(id, snapshot.streamClock);
      const visible = page.statuses.filter(status => classifyStreamStatus(source, status, {
        me,
        constraints: flags,
        delivered: source.type === 'list',
      }) === 'accept');
      const gated = protectStatusBodies(visible, movedSince);
      const currentItems = listOf(getState().getIn(['mix_timelines', columnKey, 'sources', keyForSource, 'ids']));
      const historyItems = listOf(getState().getIn(['mix_timelines', columnKey, 'split', 'history', 'sources', keyForSource, 'ids']));
      const items = range.side === 'history' ? historyItems : currentItems;
      const paneState = mixPaneSource(getState, columnKey, keyForSource, range.side);
      const tail = exhaustedTailSegment(items);
      const exhausted = paneExhausted(paneState) && tail && task.oldest && String(tail.oldest) === String(task.oldest);
      const placed = placeReconcileIds(items, gated.map(status => status.id), { seed: task.kind === 'empty', extendExhaustedTail: exhausted });

      storeMixPage(dispatch, getState, snapshot, page, gated, placed, columnKey, keyForSource, range.side, range.splitId, task.kind === 'empty');

      const liveEntry = ensureHistoryEntry(live.history, scope);
      const committed = commitHistoryPage(liveEntry, task, page.statuses, HISTORY_PAGE_SIZE);
      const afterItems = range.side === 'history'
        ? listOf(getState().getIn(['mix_timelines', columnKey, 'split', 'history', 'sources', keyForSource, 'ids']))
        : listOf(getState().getIn(['mix_timelines', columnKey, 'sources', keyForSource, 'ids']));

      if (committed.expandSeed && expandSeededScope(liveEntry, afterItems)) {
        retry = true;
      }

      if (committed.retry || nextHistoryTasks(liveEntry, afterItems).length) {
        retry = true;
      }
    }
  }

  return { stop: false, retry };
}

export function bindExternalFeedVisibility () {
  return (dispatch) => {
    if (typeof document === 'undefined' || bindExternalFeedVisibility.bound) {
      return;
    }

    bindExternalFeedVisibility.bound = true;
    let hiddenAt = document.visibilityState === 'hidden' ? Date.now() : 0;

    visibilityHandler = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        return;
      }

      if (document.visibilityState === 'visible') {
        const hiddenFor = hiddenAt > 0 ? Date.now() - hiddenAt : 0;

        hiddenAt = 0;
        dispatch(refreshExternalFeedCapability());
        dispatch(reconcileHeldExternalBoosts({ begin: true }));

        if (hiddenFor >= SOFT_REAUDIT_INTERVAL_MS) {
          noteExternalFeedOutage();
        }

        dispatch(resumeExternalFeedViews({
          cause: hiddenFor >= SOFT_REAUDIT_INTERVAL_MS ? 'recheck' : 'soft',
        }));
      }
    };
    document.addEventListener('visibilitychange', visibilityHandler);
  };
}
