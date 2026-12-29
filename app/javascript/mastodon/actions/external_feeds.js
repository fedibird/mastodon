import { fromJS, Map as ImmutableMap } from 'immutable';

import api from '../api';
import { fetchRelationshipsSuccess } from './accounts';
import { annotateStatuses, importFetchedAccounts, importFetchedStatuses, importFilters } from './importer';
import { normalizeFilterResult, statusSourceSignature } from './importer/normalizer';
import { revalidateUnknownFilters } from './filter_definitions';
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
import { statusHiddenByRelationships, statusIndex } from '../mix/relationship_visibility';
import { HISTORY_RELATIONSHIP_TOUCH } from '../reducers/relationships';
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

const HISTORY_AUXILIARY_LISTS = ['referenced_statuses', 'accounts', 'relationships'];

const referenceId = (value) => {
  if (value === null || value === undefined || value === false) {
    return null;
  }

  if (typeof value === 'string' || typeof value === 'number') {
    const id = String(value);

    return id ? id : null;
  }

  if (typeof value !== 'object' || value.id === undefined || value.id === null || value.id === '') {
    return null;
  }

  return String(value.id);
};

const indexById = (rows) => {
  const index = new Map();

  (rows || []).forEach(row => {
    const id = referenceId(row && row.id);

    if (id && !index.has(id)) {
      index.set(id, row);
    }
  });

  return index;
};

// Boost, quote, and the quote attached to a boost. String ids stay strings.
const dependencyIdsOf = (status) => {
  const ids = [];
  const add = (value) => {
    const id = referenceId(value);

    if (id) {
      ids.push(id);
    }
  };

  if (!status || typeof status !== 'object') {
    return ids;
  }

  add(status.reblog);
  add(status.quote);
  add(status.quote_id);

  if (status.reblog && typeof status.reblog === 'object') {
    add(status.reblog.quote);
    add(status.reblog.quote_id);
  }

  return ids;
};

const storedDependencyIds = (status) => {
  if (!status || !status.get) {
    return [];
  }

  return [status.get('reblog'), status.get('quote_id'), status.get('quote')].map(referenceId).filter(Boolean);
};

// A legacy array is a page of primary statuses, including a valid empty page.
// A compact object is a page when `statuses` is an array and every auxiliary
// list that is present is an array. A missing auxiliary list is empty. A
// present list of the wrong type is not a page.
const parseTimelineHistoryPage = (data) => {
  if (Array.isArray(data)) {
    return {
      ok: true,
      compact: false,
      statuses: data,
      referencedStatuses: [],
      accounts: [],
      relationships: [],
    };
  }

  if (!data || typeof data !== 'object' || !Array.isArray(data.statuses)) {
    return { ok: false };
  }

  for (let index = 0; index < HISTORY_AUXILIARY_LISTS.length; index += 1) {
    const key = HISTORY_AUXILIARY_LISTS[index];

    if (Object.prototype.hasOwnProperty.call(data, key) && !Array.isArray(data[key])) {
      return { ok: false };
    }
  }

  return {
    ok: true,
    compact: true,
    statuses: data.statuses,
    referencedStatuses: Array.isArray(data.referenced_statuses) ? data.referenced_statuses : [],
    accounts: Array.isArray(data.accounts) ? data.accounts : [],
    relationships: Array.isArray(data.relationships) ? data.relationships : [],
  };
};

const plainRelationshipValue = (value) => (value && value.toJS ? value.toJS() : value);

const relationshipValuesDiffer = (left, right) => {
  if (Object.is(left, right)) {
    return false;
  }

  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) {
    return true;
  }

  try {
    return JSON.stringify(left) !== JSON.stringify(right);
  } catch (ignored) {
    return true;
  }
};

// REST names the subscription map account_subscribing. The relationship
// reducer stores that map as subscribing. Compare those as one field, or an
// unchanged subscription is treated as missing and the stored map wins.
const withReduxSubscription = (relationship) => {
  if (!relationship || typeof relationship !== 'object' || !Object.prototype.hasOwnProperty.call(relationship, 'account_subscribing')) {
    return relationship;
  }

  const next = { ...relationship, subscribing: relationship.account_subscribing };

  delete next.account_subscribing;

  return next;
};

// History did not import relationships before compact. An account the user
// operated on, including an optimistic follow that is still pending or a
// follow that was undone before this response, keeps the current row. A quiet
// account keeps fields that changed after the request was built. Unchanged
// fields, including the subscription map, come from the page. A cold cache
// has no current row, so the page is the first copy.
const relationshipTouch = (relationships, id) => (
  relationships && relationships.getIn && relationships.getIn([HISTORY_RELATIONSHIP_TOUCH, String(id)])
);

const protectedRelationshipFields = (snapshot, current, id) => {
  const fields = new Set();
  const now = relationshipTouch(current, id);

  if (!now || !now.get) {
    return fields;
  }

  const before = relationshipTouch(snapshot, id);
  const nowFields = now.get('fields') || ImmutableMap();
  const beforeFields = before && before.get ? (before.get('fields') || ImmutableMap()) : ImmutableMap();
  const pending = now.get('pending') || ImmutableMap();
  const considered = new Set();

  nowFields.keySeq().forEach(field => considered.add(field));
  pending.keySeq().forEach(field => considered.add(field));

  considered.forEach(field => {
    const pendingCount = pending.get(field) || 0;
    const nowRevision = nowFields.get(field) || 0;
    const beforeRevision = beforeFields.get(field) || 0;
    const pendingBlock = field === 'blocking' && pendingCount > 0 && now.get('blockingIntent') === 'block' && nowRevision === beforeRevision;

    // A pending block does not freeze an unconfirmed false. Confirmed true is
    // kept in the merge, where the current value is known.
    if (!pendingBlock && (pendingCount > 0 || nowRevision !== beforeRevision)) {
      fields.add(field);
    }
  });

  // An unblock request does not write blocking false. Keep the current true
  // until that request succeeds or fails.
  if ((pending.get('blocking') || 0) > 0 && now.get('blockingIntent') === 'unblock' && !fields.has('blocking')) {
    fields.add('blocking');
  }

  return fields;
};

// One number per history GET, assigned just before the request. It orders
// this client's in-flight pages. It is not a server snapshot time.
let historyRequestSerial = 0;

const nextHistoryRequest = () => {
  historyRequestSerial += 1;

  return historyRequestSerial;
};

const relationshipsKeepingLocalChanges = (current, snapshot, incoming, requestSequence) => {
  const adoptedById = {};

  if (!incoming || !incoming.length) {
    return { rows: [], adoptedById };
  }

  const rows = incoming.map(relationship => {
    const normalized = withReduxSubscription(relationship);

    if (!normalized || normalized.id === undefined || normalized.id === null) {
      return normalized;
    }

    const now = current && current.get && current.get(String(normalized.id));
    const kept = new Set();

    if (now && now.get) {
      const merged = { ...normalized };
      const protectedFields = protectedRelationshipFields(snapshot, current, String(normalized.id));
      const before = snapshot && snapshot.get && snapshot.get(String(normalized.id));
      const existedAtRequest = !!(before && before.get);
      const beforeTouch = relationshipTouch(snapshot, normalized.id);

      now.forEach((value, key) => {
        const currentValue = plainRelationshipValue(value);
        const previousValue = before && before.get ? plainRelationshipValue(before.get(key)) : undefined;
        const touch = relationshipTouch(current, normalized.id);
        const fetchedAt = touch && touch.getIn ? (touch.getIn(['fetched', key]) || 0) : 0;
        const fetchedBefore = beforeTouch && beforeTouch.getIn ? (beforeTouch.getIn(['fetched', key]) || 0) : 0;
        const localField = !!(touch && touch.getIn && touch.getIn(['localFields', key]));
        const laterHistory = fetchedAt > requestSequence;
        // The stamp explains the value only while that history write is still
        // the value in the store. A later full replacement clears it.
        const explainedByEarlierHistory = fetchedAt > fetchedBefore && fetchedAt <= requestSequence;
        // Another field's pending does not uncover this one. A cold value from
        // a fetch, with no history stamp, stays. A local success still lets
        // the page fill the fields that action does not own.
        const createdByUnknownFetch = !existedAtRequest && !protectedFields.has(key) && fetchedAt === 0 && !localField;
        const changedExisting = existedAtRequest && relationshipValuesDiffer(previousValue, currentValue) && !explainedByEarlierHistory;
        let keep = protectedFields.has(key) || laterHistory || createdByUnknownFetch || changedExisting || merged[key] === undefined;
        const pendingBlock = (touch && touch.get && (touch.getIn(['pending', 'blocking']) || 0) > 0) && touch.get('blockingIntent') === 'block';
        const blockRevisionMoved = ((touch && touch.getIn && (touch.getIn(['fields', 'blocking']) || 0)) !== (beforeTouch && beforeTouch.getIn ? (beforeTouch.getIn(['fields', 'blocking']) || 0) : 0));

        // Pending block accepts an explicit true, and does not let a later
        // false replace a true that is already stored. A later history that
        // already adopted false stays false. A successful unblock still owns
        // the field through its revision.
        if (key === 'blocking' && pendingBlock && !blockRevisionMoved) {
          if (currentValue === true) {
            keep = true;
          } else if (normalized.blocking === true && !laterHistory) {
            keep = false;
          }
        }

        if (keep) {
          merged[key] = currentValue;
          kept.add(key);
        }
      });

      ['notifying', 'notifying_reblogs'].forEach(field => {
        if (protectedFields.has(field) && !(now.has && now.has(field))) {
          delete merged[field];
          kept.add(field);
        }
      });

      adoptedById[String(normalized.id)] = Object.keys(normalized).filter(key => key !== 'id' && !kept.has(key));

      return merged;
    }

    adoptedById[String(normalized.id)] = Object.keys(normalized).filter(key => key !== 'id');

    return normalized;
  });

  return { rows, adoptedById };
};

// One merged view for placement and for the relationships we import. An owned
// account stays as it is now. Everyone else on the page is merged once.
const effectiveHistoryRelationships = (snapshot, current, incoming, requestSequence) => {
  const { rows, adoptedById } = relationshipsKeepingLocalChanges(current, snapshot, incoming, requestSequence);
  const imports = [];
  const map = (current && current.withMutations ? current : fromJS({})).withMutations(draft => {
    rows.forEach(merged => {
      if (!merged || merged.id === undefined || merged.id === null) {
        return;
      }

      draft.set(String(merged.id), fromJS(merged));
      imports.push(merged);
    });
  });

  return { map, imports, adoptedById };
};

// Block or mute of the author, or of the boosted author, keeps that primary
// out of placement and out of import. A quote does not hide its parent.
// domain_blocking is not a timeline removal: the existing timeline reducer
// only drops rows for block and mute. An account with no relationship row is
// not treated as domain-blocked.
const historyPlaceIds = (relationships, page, gated, statuses) => {
  const index = statusIndex([gated, page.referencedStatuses, page.statuses]);

  return (gated || []).filter(status => !statusHiddenByRelationships(relationships, status, {
    index,
    statuses,
  })).map(status => status.id);
};

const pageHasOwn = (body, key) => !!(body && Object.prototype.hasOwnProperty.call(body, key));

const pollOptionTitles = (poll) => {
  if (!poll) {
    return null;
  }

  const options = poll.get ? poll.get('options') : poll.options;

  if (!options || typeof options.map !== 'function') {
    return null;
  }

  return options.map(option => {
    if (!option) {
      return '';
    }

    return option.get ? (option.get('title') || '') : (option.title || '');
  }).join('\n');
};

const readField = (status, key) => {
  if (!status) {
    return undefined;
  }

  return status.get ? status.get(key) : status[key];
};

const hasField = (status, key) => {
  if (!status) {
    return false;
  }

  return status.get ? status.has(key) : Object.prototype.hasOwnProperty.call(status, key);
};

const asList = (value) => {
  if (!value) {
    return [];
  }

  if (typeof value.toArray === 'function') {
    return value.toArray();
  }

  return Array.isArray(value) ? value : null;
};

const sortedJoin = (items) => (items || []).map(item => (item === undefined || item === null ? '' : String(item))).filter(Boolean).sort().join('\n');

const tagSignature = (tags) => {
  const list = asList(tags);

  if (!list) {
    return '';
  }

  return sortedJoin(list.map(tag => {
    if (!tag) {
      return '';
    }

    if (typeof tag === 'string') {
      return tag.toLowerCase();
    }

    const name = tag.get ? tag.get('name') : tag.name;

    return name ? String(name).toLowerCase() : '';
  }));
};

const idSignature = (ids) => {
  const list = asList(ids);

  if (!list) {
    return '';
  }

  return sortedJoin(list.map(item => referenceId(item) || (typeof item === 'string' || typeof item === 'number' ? String(item) : '')));
};

const referenceSignature = (references) => {
  const list = asList(references);

  if (!list) {
    return '';
  }

  return sortedJoin(list.map(item => {
    if (!item) {
      return '';
    }

    if (typeof item === 'string') {
      return item;
    }

    return (item.get ? item.get('url') : item.url) || referenceId(item) || '';
  }));
};

// 'same' when the REST fields a keyword or tag filter can see match.
// 'unknown' when the page does not carry a field the stored status has, so a
// hide must not be cleared. 'different' when a carried field disagrees.
// updated_at is not part of this: a counter refresh is still the same target.
const compareCarried = (stored, body, key, signature) => {
  const storedSig = signature(readField(stored, key));

  if (!hasField(body, key)) {
    return storedSig ? 'unknown' : 'same';
  }

  return signature(readField(body, key)) === storedSig ? 'same' : 'different';
};

const comparePoll = (stored, body, polls) => {
  const storedId = referenceId(readField(stored, 'poll'));
  const pageHasPoll = hasField(body, 'poll') && body.poll;

  if (!pageHasPoll) {
    return storedId ? 'unknown' : 'same';
  }

  if (!storedId) {
    return 'different';
  }

  const storedPoll = polls && polls.get && polls.get(storedId);
  const storedTitles = pollOptionTitles(storedPoll);
  const pageTitles = pollOptionTitles(body.poll);

  if (storedTitles === null || pageTitles === null) {
    return 'unknown';
  }

  return storedTitles === pageTitles ? 'same' : 'different';
};

const compareEditedAt = (stored, body) => {
  const storedEdited = readField(stored, 'edited_at') || '';

  if (!hasField(body, 'edited_at')) {
    return storedEdited ? 'unknown' : 'same';
  }

  return String(storedEdited) === String(body.edited_at || '') ? 'same' : 'different';
};

const compareText = (stored, body, key) => {
  const storedText = readField(stored, key) || '';

  if (!hasField(body, key)) {
    return storedText ? 'unknown' : 'same';
  }

  return String(storedText) === String(body[key] || '') ? 'same' : 'different';
};

const filterTargetVerdict = (stored, body, polls) => {
  if (statusSourceSignature(stored) !== statusSourceSignature(body)) {
    return 'different';
  }

  const parts = [
    compareCarried(stored, body, 'tags', tagSignature),
    comparePoll(stored, body, polls),
    compareCarried(stored, body, 'references', referenceSignature),
    compareCarried(stored, body, 'status_reference_ids', idSignature),
    compareEditedAt(stored, body),
    compareText(stored, body, 'url'),
  ];

  if (parts.indexOf('different') !== -1) {
    return 'different';
  }

  if (parts.indexOf('unknown') !== -1) {
    return 'unknown';
  }

  return 'same';
};

const QUOTE_MASK_FLAGS = ['blocking', 'blocked_by', 'muting', 'domain_blocking'];

// quote_muted on a status is that status's own author, not the author of a
// quote nested inside it. components/status reads this field on the quoted row.
// A complete relationship has all four flags. Anything less must not clear a
// stored true. Compact statuses omit quote_muted, so this OR is the mute.
const relationshipFlagValue = (row, key) => {
  if (!row) {
    return undefined;
  }

  return row.get ? row.get(key) : row[key];
};

const relationshipFlagsComplete = (row) => QUOTE_MASK_FLAGS.every(key => typeof relationshipFlagValue(row, key) === 'boolean');

const relationshipConceals = (row) => QUOTE_MASK_FLAGS.some(key => relationshipFlagValue(row, key) === true);

const pageRelationshipFor = (pageRelationships, accountId) => {
  const match = (pageRelationships || []).find(item => item && String(item.id) === String(accountId));

  return match ? withReduxSubscription(match) : null;
};

// A stored true is cleared only by this page's own complete raw relationship,
// or by an explicit legacy quote_muted false on the status. A row completed
// from cache, a partial adoption, and a single-flag success such as a domain
// unblock are not that authority. A newer true still conceals.
const quoteMuteFromRelationship = (relationships, stored, authority) => {
  const accountId = referenceId(stored && stored.get && stored.get('account'));
  const relationship = accountId && relationships && relationships.get && relationships.get(accountId);

  if (relationshipConceals(relationship)) {
    return true;
  }

  const pageRow = authority && pageRelationshipFor(authority.pageRelationships, accountId);

  if (relationshipFlagsComplete(pageRow) && !relationshipConceals(pageRow)) {
    return false;
  }

  return null;
};

const quoteMuteAnnotation = (stored, relationships, authority) => {
  const quoteMute = quoteMuteFromRelationship(relationships, stored, authority);

  if (quoteMute === null || !stored || !stored.get || stored.get('quote_muted') === quoteMute) {
    return null;
  }

  return { id: String(stored.get('id')), quote_muted: quoteMute };
};

const pageFiltered = (body) => {
  if (pageHasOwn(body, 'filtered')) {
    return body.filtered || [];
  }

  if (pageHasOwn(body, 'filter_results')) {
    return body.filter_results || [];
  }

  return null;
};

const normalizePageFiltered = (filtered) => {
  const definitions = [];
  const unknownIds = [];
  const results = (filtered || []).map(result => {
    if (result && result.filter !== undefined && result.filter !== null) {
      const id = String(typeof result.filter === 'object' ? result.filter.id : result.filter);

      if (id && id !== 'undefined') {
        unknownIds.push(id);
      }

      if (typeof result.filter === 'object' && result.filter.id !== undefined && result.filter.id !== null) {
        definitions.push({ ...result.filter, id: String(result.filter.id) });
      }
    }

    return normalizeFilterResult(result);
  });

  return { results, definitions, unknownIds };
};

// Page metadata only. A current filterMatches overlay is not copied onto
// filtered: the selector reads that overlay, including a later clear.
const storedAnnotation = (state, stored, body, filtersAtRequest, relationships, authority) => {
  const verdict = filterTargetVerdict(stored, body, state.get('polls'));
  const generation = state.getIn(['filterMatches', 'generation'], 0);
  const rulesCurrent = generation === filtersAtRequest;
  const filtered = pageFiltered(body);
  const update = { id: String(stored.get('id')) };

  if (verdict === 'same' && rulesCurrent && filtered !== null) {
    const normalized = normalizePageFiltered(filtered);

    update.filtered = normalized.results;
    update.definitions = normalized.definitions;
    update.unknownIds = normalized.unknownIds;
  }

  const quoteMute = quoteMuteFromRelationship(relationships, stored, authority);

  if (quoteMute !== null) {
    update.quote_muted = quoteMute;
  } else if (verdict === 'same' && pageHasOwn(body, 'quote_muted')) {
    const clearing = body.quote_muted === false && stored.get('quote_muted') === true;
    const relationship = relationships && relationships.get && relationships.get(referenceId(stored.get('account')));
    const concealed = relationship && relationship.get && QUOTE_MASK_FLAGS.some(key => relationship.get(key) === true);

    if (!(clearing && concealed)) {
      update.quote_muted = body.quote_muted;
    }
  }

  if (update.filtered === undefined && update.quote_muted === undefined) {
    return null;
  }

  return update;
};

// Normal home/list history only. Primary rows decide coverage, including a
// primary that block or mute keeps out of the timeline. Auxiliary compact
// data is imported only when this page inserts at least one primary, and only
// for that insert:
// - the inserted primary bodies, after protectStatusBodies
// - a referenced body, or another primary on this page, when an inserted body
//   points at it and the status store does not already hold it (boost, quote,
//   quote of a boost, including a same-page primary)
// - when the store already holds that body and this page judged the same
//   body, the page's filter result and quote_muted only. The stored record
//   is not passed back through the status normalizer
// - accounts for those bodies when the account record is missing. An existing
//   account is not imported again
// - relationships for the inserted primary and its boost or quote authors,
//   including a quote whose body is already stored. An account the user
//   operated on keeps the current row. account_subscribing is subscribing
// A referenced row is never inserted here. A missing reference stays missing.
// No extra request is made. Zero inserts skip account, relationship, filter,
// and status import.
const importInsertedHistory = (dispatch, getState, page, gated, placed, movedSince, relationshipsAtRequest, filtersAtRequest, resolvedRelationships, historyRequest) => {
  const inserted = new Set((placed.inserted || []).map(id => String(id)));
  const fresh = (gated || []).filter(status => status && inserted.has(String(status.id)));

  if (!fresh.length) {
    return;
  }

  const state = getState();
  const referencedById = indexById(page.referencedStatuses);
  const primaryById = indexById(page.statuses);
  const importedIds = new Set(fresh.map(status => String(status.id)));
  const dependencies = [];
  const annotations = [];
  const neededAccountIds = new Set();
  const neededRelationshipIds = new Set();
  const queue = [];
  const seen = new Set();

  const collectAccount = (status, { relationship = false } = {}) => {
    const id = referenceId(status && status.account);

    if (id) {
      neededAccountIds.add(id);

      if (relationship) {
        neededRelationshipIds.add(id);
      }
    }

    if (status && status.account && typeof status.account === 'object' && status.account.moved) {
      const moved = referenceId(status.account.moved);

      if (moved) {
        neededAccountIds.add(moved);
      }
    }
  };

  fresh.forEach(status => {
    collectAccount(status, { relationship: true });
    dependencyIdsOf(status).forEach(id => queue.push(id));
  });

  while (queue.length) {
    const id = queue.shift();

    if (!id || seen.has(id) || importedIds.has(id)) {
      continue;
    }

    seen.add(id);
    const stored = state.getIn(['statuses', id]);

    if (stored && stored.get) {
      const accountId = referenceId(stored.get('account'));

      if (accountId) {
        neededRelationshipIds.add(accountId);

        if (!state.getIn(['accounts', accountId])) {
          neededAccountIds.add(accountId);
        }
      }

      const storedCandidate = referencedById.get(id) || primaryById.get(id);
      const storedBody = protectStatusBodies(storedCandidate ? [storedCandidate] : [], movedSince)[0];
      const relationships = resolvedRelationships && resolvedRelationships.map;
      const quoteAuthority = {
        pageRelationships: page.relationships,
        snapshot: relationshipsAtRequest,
        current: getState().get('relationships'),
      };
      const annotation = storedBody
        ? storedAnnotation(state, stored, storedBody, filtersAtRequest, relationships, quoteAuthority)
        : quoteMuteAnnotation(stored, relationships, quoteAuthority);

      if (annotation) {
        annotations.push(annotation);
      }

      storedDependencyIds(stored).forEach(dep => queue.push(dep));
      continue;
    }

    const candidate = referencedById.get(id) || primaryById.get(id);
    const body = protectStatusBodies(candidate ? [candidate] : [], movedSince)[0];

    if (!body) {
      continue;
    }

    const quoteMute = quoteMuteFromRelationship(resolvedRelationships && resolvedRelationships.map, fromJS(body), {
      pageRelationships: page.relationships,
      snapshot: relationshipsAtRequest,
      current: getState().get('relationships'),
    });

    dependencies.push(quoteMute === null ? body : { ...body, quote_muted: quoteMute });
    importedIds.add(id);
    collectAccount(body, { relationship: true });
    dependencyIdsOf(body).forEach(dep => queue.push(dep));
  }

  const accounts = (page.accounts || []).filter(account => account && neededAccountIds.has(String(account.id)));

  if (accounts.length) {
    dispatch(importFetchedAccounts(accounts));
  }

  // Accounts first, then the bodies the importer turns into statuses, polls,
  // and filter definitions, then relationships. This is the normal timeline
  // compact order. Mix filterResults are not used, so hide/warn stays on the
  // status. Relationships are limited to the accounts imported above.
  const freshForImport = fresh.map(status => {
    if (!status || pageHasOwn(status, 'quote_muted')) {
      return status;
    }

    const stored = state.getIn(['statuses', String(status.id)]);

    if (!stored || !stored.get || stored.get('quote_muted') !== true) {
      return status;
    }

    const quoteMute = quoteMuteFromRelationship(resolvedRelationships && resolvedRelationships.map, stored, {
      pageRelationships: page.relationships,
      snapshot: relationshipsAtRequest,
      current: getState().get('relationships'),
    });

    if (quoteMute === false) {
      return { ...status, quote_muted: false };
    }

    return { ...status, quote_muted: true };
  });

  dispatch(importFetchedStatuses(dependencies.concat(freshForImport)));

  if (annotations.length) {
    const definitions = [];
    const unknownIds = [];

    annotations.forEach(annotation => {
      (annotation.definitions || []).forEach(definition => definitions.push(definition));
      (annotation.unknownIds || []).forEach(id => unknownIds.push(id));
    });

    if (definitions.length) {
      dispatch(importFilters(definitions));
    }

    if (unknownIds.length) {
      dispatch(revalidateUnknownFilters(unknownIds));
    }

    dispatch(annotateStatuses(annotations.map(annotation => ({
      id: annotation.id,
      filtered: annotation.filtered,
      quote_muted: annotation.quote_muted,
    }))));
  }

  const relationships = (resolvedRelationships && resolvedRelationships.imports || []).filter(item => (
    item && neededRelationshipIds.has(String(item.id))
  ));
  const historyFields = {};

  relationships.forEach(item => {
    const fields = resolvedRelationships && resolvedRelationships.adoptedById && resolvedRelationships.adoptedById[String(item.id)];

    if (fields && fields.length) {
      historyFields[String(item.id)] = fields;
    }
  });

  if (relationships.length) {
    const current = getState().get('relationships');
    const confirmedBlocks = relationships.filter(item => {
      const touch = relationshipTouch(current, item.id);

      return item.blocking === true && (historyFields[String(item.id)] || []).includes('blocking') &&
        touch && touch.get('blockingIntent') === 'block' && touch.getIn(['pending', 'blocking'], 0) > 0;
    });

    dispatch({
      ...fetchRelationshipsSuccess(relationships),
      historyRequest,
      historyFields,
      confirmedBlocks,
      blockStatuses: confirmedBlocks.length ? getState().get('statuses') : undefined,
    });
  }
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
  const historyRequest = nextHistoryRequest();
  const relationshipsAtRequest = getState().get('relationships');
  const filtersAtRequest = getState().getIn(['filterMatches', 'generation'], 0);
  const response = await client.get(path, { params: { ...params, limit: HISTORY_PAGE_SIZE, max_id: cursorId, compact: true } });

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

  const page = parseTimelineHistoryPage(response.data);

  if (!page.ok) {
    return { pages, retry: false, stop: true };
  }

  const movedSince = (id) => externalFeedSession.statusMovedSince(id, snapshot.streamClock);
  const currentItems = listOf(getState().getIn(['timelines', range.timeline, 'items']));
  const gated = protectStatusBodies(page.statuses, movedSince);
  const resolvedRelationships = effectiveHistoryRelationships(relationshipsAtRequest, getState().get('relationships'), page.relationships, historyRequest);
  const placed = placeReconcileIds(currentItems, historyPlaceIds(resolvedRelationships.map, page, gated, getState().get('statuses')), { extendExhaustedTail: true });

  importInsertedHistory(dispatch, getState, page, gated, placed, movedSince, relationshipsAtRequest, filtersAtRequest, resolvedRelationships, historyRequest);

  if (placed.inserted.length) {
    dispatch({
      type: TIMELINE_EXTERNAL_RECONCILE,
      timeline: range.timeline,
      removeIds: [],
      insertIds: placed.inserted,
      extendExhaustedTail: true,
    });
  }

  const liveEntry = ensureHistoryEntry(live.history, range.scope);
  const more = noteExhaustedPage(liveEntry, cursorId, page.statuses, HISTORY_PAGE_SIZE);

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

      const query = { ...params, limit: HISTORY_PAGE_SIZE, compact: true };

      if (task.cursor) {
        query.max_id = task.cursor;
      }

      const historyRequest = nextHistoryRequest();
      const relationshipsAtRequest = getState().get('relationships');
      const filtersAtRequest = getState().getIn(['filterMatches', 'generation'], 0);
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

      const page = parseTimelineHistoryPage(response.data);

      if (!page.ok) {
        return { stop: true, retry: false };
      }
      const movedSince = (id) => externalFeedSession.statusMovedSince(id, snapshot.streamClock);
      const currentItems = listOf(getState().getIn(['timelines', range.timeline, 'items']));
      const gated = protectStatusBodies(page.statuses, movedSince);
      const resolvedRelationships = effectiveHistoryRelationships(relationshipsAtRequest, getState().get('relationships'), page.relationships, historyRequest);
      const placed = placeReconcileIds(currentItems, historyPlaceIds(resolvedRelationships.map, page, gated, getState().get('statuses')), { seed: task.kind === 'empty' });

      importInsertedHistory(dispatch, getState, page, gated, placed, movedSince, relationshipsAtRequest, filtersAtRequest, resolvedRelationships, historyRequest);

      if (placed.inserted.length) {
        dispatch({
          type: TIMELINE_EXTERNAL_RECONCILE,
          timeline: range.timeline,
          removeIds: [],
          insertIds: placed.inserted,
          seed: task.kind === 'empty',
        });
      }

      const liveEntry = ensureHistoryEntry(live.history, range.scope);
      const committed = commitHistoryPage(liveEntry, task, page.statuses, HISTORY_PAGE_SIZE);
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
