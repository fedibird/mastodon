import {
  TIMELINE_UPDATE,
  TIMELINE_DELETE,
  TIMELINE_EXPIRE,
  TIMELINE_CLEAR,
  TIMELINE_EXPAND_SUCCESS,
  TIMELINE_EXPAND_REQUEST,
  TIMELINE_EXPAND_FAIL,
  TIMELINE_SCROLL_TOP,
  TIMELINE_CONNECT,
  TIMELINE_DISCONNECT,
  TIMELINE_EXTERNAL_CLEAR_VIEW,
  TIMELINE_EXTERNAL_RECONCILE,
  TIMELINE_LOAD_PENDING,
  TIMELINE_MARK_AS_PARTIAL,
  TIMELINE_SPLIT_CREATE,
  TIMELINE_SPLIT_DESTROY,
  TIMELINE_SPLIT_KEEP_LIVE,
  TIMELINE_SPLIT_SAVE_RETURN_ANCHOR,
  TIMELINE_SPLIT_CLEAR_RETURN_ANCHOR,
} from '../actions/timelines';
import {
  RELATIONSHIPS_FETCH_SUCCESS,
  ACCOUNT_BLOCK_SUCCESS,
  ACCOUNT_MUTE_SUCCESS,
  ACCOUNT_UNFOLLOW_SUCCESS,
  ACCOUNT_UNSUBSCRIBE_SUCCESS,
} from '../actions/accounts';
import { Map as ImmutableMap, List as ImmutableList, fromJS } from 'immutable';
import compareId from '../compare_id';
import { uniqWithoutNull } from '../utils/uniq';
import { appendOlderThanTail, insertIdDescending, isExternalStatus, placeReconcileIds, spliceHistory } from '../external_feeds/reconcile';
import {
  WINDOW_HISTORY_ANCHOR,
  WINDOW_HISTORY_FAIL,
  WINDOW_HISTORY_REQUEST,
  WINDOW_HISTORY_SUCCESS,
} from '../windowed_history/types';
import {
  WINDOW_SEEK_BEGIN,
  WINDOW_SEEK_COMMIT,
  WINDOW_SEEK_FAIL,
  WINDOW_SEEK_POINT,
  WINDOW_SEEK_RESTORE,
  WINDOW_SEEK_SCROLL,
} from '../timeline_seek/constants';
import {
  HISTORY_RESUME_BEGIN,
  HISTORY_RESUME_CANCEL,
  HISTORY_RESUME_SETTLE,
} from '../timeline_position/constants';
import {
  beginHistoryResume,
  cancelHistoryResumeState,
  noteHistoryResumeOnSeek,
  settleHistoryResume,
} from '../timeline_position/reduce';
import { ACCOUNT_CONTEXT_CLOSE, ACCOUNT_CONTEXT_OPEN, ACCOUNT_CONTEXT_PREFIX } from '../timeline_seek/account_context';
import { beginSeekState, commitSeekState, failSeekState, pointLoadedSeek, restoreJumpWindow, settleSeekScroll } from '../timeline_seek/reduce';
import {
  failHistory,
  initialHistoryWindow,
  keptHistoryItems,
  placeHistoryAnchor,
  requestHistory,
  succeedExpandedHistory,
  succeedHistory,
  syncHistoryEdges,
} from '../windowed_history/timeline_state';


const initialState = ImmutableMap();

const initialTimeline = ImmutableMap({
  unread: 0,
  online: false,
  top: true,
  isLoading: false,
  paginationError: false,
  hasMore: true,
  pendingItems: ImmutableList(),
  items: ImmutableList(),
});

const expandNormalizedTimeline = (state, timeline, statuses, next, isPartial, isLoadingRecent, usePendingItems, keepHeadGap) => {
  return state.update(timeline, initialTimeline, map => map.withMutations(mMap => {
    mMap.set('isLoading', false);
    mMap.set('paginationError', false);
    mMap.set('isPartial', isPartial);

    if (!next && !isLoadingRecent) mMap.set('hasMore', false);

    if (timeline.endsWith(':pinned')) {
      mMap.set('items', statuses.map(status => status.get('id')));
    } else if (!statuses.isEmpty()) {
      usePendingItems = isLoadingRecent && (usePendingItems || !mMap.get('pendingItems').isEmpty());

      mMap.update(usePendingItems ? 'pendingItems' : 'items', ImmutableList(), oldIds => {
        const newIds = statuses.map(status => status.get('id'));

        const lastIndex = oldIds.findLastIndex(id => id !== null && compareId(id, newIds.last()) >= 0) + 1;
        const firstIndex = oldIds.take(lastIndex).findLastIndex(id => id !== null && compareId(id, newIds.first()) > 0);

        if (firstIndex < 0) {
          return uniqWithoutNull(isPartial || keepHeadGap ? newIds.unshift(null) : newIds).concat(oldIds.skip(lastIndex));
        }

        return uniqWithoutNull(oldIds.take(firstIndex + 1).concat(
          isPartial && oldIds.get(firstIndex) !== null ? newIds.unshift(null) : newIds,
          oldIds.skip(lastIndex),
        ));
      });
    }
  }));
};

const newestNonNull = (list) => {
  let newest = null;

  (list || ImmutableList()).forEach(id => {
    if (id === null || id === undefined) {
      return;
    }

    const value = String(id);

    if (newest === null || compareId(value, newest) > 0) {
      newest = value;
    }
  });

  return newest;
};

const containsId = (list, id) => (list || ImmutableList()).some(item => item !== null && item !== undefined && String(item) === String(id));

const replaceItems = (state, timeline, items) => {
  let next = state.setIn([timeline, 'items'], ImmutableList(items));

  if (next.getIn([timeline, 'window'])) {
    next = next.update(timeline, syncHistoryEdges);
  }

  return next;
};

// A stream event may fill a hole inside a loaded run. It may extend a tail
// only after an empty older page has confirmed that tail is complete.
// While hasMore is still true, one remaining id must not grow downward:
// that would move the next max_id past posts that have not been fetched.
const placeLoadedExternal = (items, id, exhausted) => {
  const interior = spliceHistory(items, [id]);

  if (!exhausted) {
    return interior;
  }

  const tail = appendOlderThanTail(interior.items, [id]);

  if (!tail.inserted.length) {
    return interior;
  }

  return { items: tail.items, inserted: interior.inserted.concat(tail.inserted) };
};

// Ordinary arrivals stay prepended. An external id that falls strictly inside
// a loaded contiguous run is placed there, including across a split history
// pane. Newer external ids keep the existing top/pending path. An external id
// between pending and the loaded top is inserted into pending by id. An id
// older than an open tail stays out so paging can still load the middle.
const placeExternalUpdate = (state, timeline, status, usePendingItems, retainFullscreenHistory) => {
  const id = status.get('id');

  if (id === null || id === undefined || id === '') {
    return state;
  }

  const items = state.getIn([timeline, 'items'], ImmutableList());
  const pending = state.getIn([timeline, 'pendingItems'], ImmutableList());

  if (containsId(items, id) || containsId(pending, id)) {
    return state;
  }

  let next = state;
  let placed = false;
  const splitTimeline = next.getIn([timeline, 'splitTimelineId']);

  if (splitTimeline && next.has(splitTimeline)) {
    const splitItems = next.getIn([splitTimeline, 'items'], ImmutableList());

    if (!containsId(splitItems, id)) {
      const history = placeLoadedExternal(splitItems.toArray(), id, next.getIn([splitTimeline, 'hasMore']) === false);

      if (history.inserted.length) {
        next = replaceItems(next, splitTimeline, history.items);
        placed = true;
      }
    }
  }

  const direct = placeLoadedExternal(
    next.getIn([timeline, 'items'], ImmutableList()).toArray(),
    id,
    next.getIn([timeline, 'hasMore']) === false,
  );

  if (direct.inserted.length) {
    next = replaceItems(next, timeline, direct.items);
    placed = true;
  }

  if (placed) {
    return next;
  }

  const pendingNow = next.getIn([timeline, 'pendingItems'], ImmutableList());
  const itemsNow = next.getIn([timeline, 'items'], ImmutableList());
  const pendingNewest = newestNonNull(pendingNow);
  const itemsNewest = newestNonNull(itemsNow);
  let top = pendingNewest || itemsNewest;

  if (pendingNewest && itemsNewest) {
    top = compareId(pendingNewest, itemsNewest) > 0 ? pendingNewest : itemsNewest;
  }

  if (!top || compareId(String(id), top) > 0) {
    return prependTimeline(next, timeline, status, usePendingItems, retainFullscreenHistory);
  }

  if (pendingNewest && compareId(String(id), pendingNewest) < 0 && (!itemsNewest || compareId(String(id), itemsNewest) > 0)) {
    return next.update(timeline, initialTimeline, map => map
      .set('pendingItems', ImmutableList(insertIdDescending(pendingNow.toArray(), id)))
      .update('unread', unread => unread + 1));
  }

  return next;
};

const prependTimeline = (state, timeline, status, usePendingItems, retainFullscreenHistory) => {
  const top = state.getIn([timeline, 'top']);
  // While a split is active, keep new ids out of items so the top-of-timeline
  // trim cannot drop arrivals before they are restored as pending.
  const queueAsPending = !!state.getIn([timeline, 'splitTimelineId']) || usePendingItems || !state.getIn([timeline, 'pendingItems'], ImmutableList()).isEmpty();

  if (queueAsPending) {
    if (state.getIn([timeline, 'pendingItems'], ImmutableList()).includes(status.get('id')) || state.getIn([timeline, 'items'], ImmutableList()).includes(status.get('id'))) {
      return state;
    }

    return state.update(timeline, initialTimeline, map => map.update('pendingItems', list => list.unshift(status.get('id'))).update('unread', unread => unread + 1));
  }

  const ids        = state.getIn([timeline, 'items'], ImmutableList());
  const includesId = ids.includes(status.get('id'));
  const unread     = state.getIn([timeline, 'unread'], 0);

  if (includesId) {
    return state;
  }

  let newIds = ids;

  return state.update(timeline, initialTimeline, map => map.withMutations(mMap => {
    if (!top) mMap.set('unread', unread + 1);
    if (top && !retainFullscreenHistory && ids.size > 40) newIds = newIds.take(20);
    mMap.set('items', newIds.unshift(status.get('id')));
  }));
};

const updateTimeline = (state, timeline, status, usePendingItems, retainFullscreenHistory) => {
  if (isExternalStatus(status)) {
    return placeExternalUpdate(state, timeline, status, usePendingItems, retainFullscreenHistory);
  }

  return prependTimeline(state, timeline, status, usePendingItems, retainFullscreenHistory);
};

const dropStatusId = (list, id) => (
  list && typeof list.filterNot === 'function' ? list.filterNot(item => item === id) : ImmutableList()
);

const deleteStatus = (state, id, references, exclude_account = null) => {
  state.keySeq().forEach(timeline => {
    if (exclude_account !== null && (timeline === `account:${exclude_account}` || String(timeline).startsWith(`account:${exclude_account}:`))) {
      return;
    }

    const current = state.get(timeline);

    // One column with a missing list, or a non-timeline entry, must not stop
    // the other columns from dropping the id. A repeated delete is a no-op.
    if (!current || typeof current.get !== 'function' || typeof current.update !== 'function') {
      return;
    }

    let next = current
      .update('items', ImmutableList(), list => dropStatusId(list, id))
      .update('pendingItems', ImmutableList(), list => dropStatusId(list, id));

    if (next.get('window')) {
      next = syncHistoryEdges(next);
    }

    state = state.set(timeline, next);
  });

  // Remove reblogs of deleted status
  references?.forEach(ref => {
    if (ref === undefined || ref === null || ref === '') {
      return;
    }

    state = deleteStatus(state, ref, [], exclude_account);
  });

  return state;
};

const expireStatus = (state, id, references, exclude_account) => {
  state.keySeq().forEach(timeline => {
    if (exclude_account === null || (timeline !== `account:${exclude_account}` && !timeline.startsWith(`account:${exclude_account}:`))) {
      const helper = list => list.filterNot(item => item === id);
      state = state.updateIn([timeline, 'items'], helper).updateIn([timeline, 'pendingItems'], helper);

      if (state.getIn([timeline, 'window'])) {
        state = state.update(timeline, syncHistoryEdges);
      }
    }
  });

  // Remove reblogs of deleted status
  references.forEach(ref => {
    state = deleteStatus(state, ref, []);
  });

  return state;
};

const clearTimeline = (state, timeline) => {
  return state.set(timeline, initialTimeline);
};

const filterTimelines = (state, relationship, statuses) => {
  let references;

  statuses.forEach(status => {
    if (status.get('account') !== relationship.id) {
      return;
    }

    references = statuses.filter(item => item.get('reblog') === status.get('id')).map(item => item.get('id'));
    state      = deleteStatus(state, status.get('id'), references, relationship.id);
  });

  return state;
};

const filterTimeline = (timeline, state, relationship, statuses) => {
  const helper = list => list.filterNot(statusId => statuses.getIn([statusId, 'account']) === relationship.id);
  return state.updateIn([timeline, 'items'], ImmutableList(), helper).updateIn([timeline, 'pendingItems'], ImmutableList(), helper);
};

const updateTop = (state, timeline, top) => {
  return state.update(timeline, initialTimeline, map => map.withMutations(mMap => {
    if (top) mMap.set('unread', mMap.get('pendingItems').size);
    mMap.set('top', top);
  }));
};

const SPLIT_TIMELINE_MARKER = ':split:';

const splitSourceTimeline = (timeline) => {
  if (typeof timeline !== 'string') {
    return null;
  }

  const index = timeline.indexOf(SPLIT_TIMELINE_MARKER);

  if (index <= 0) {
    return null;
  }

  return timeline.slice(0, index);
};

const isStaleSplitTimeline = (state, timeline) => {
  // A context host may be opened from a column id that already contains
  // ":split:". That host is not the split owned by the text before the marker.
  if (state.getIn([timeline, 'contextHost']) === true) {
    return false;
  }

  const sourceTimeline = splitSourceTimeline(timeline);

  if (!sourceTimeline) {
    return false;
  }

  return state.getIn([sourceTimeline, 'splitTimelineId']) !== timeline;
};

const firstStatusId = (ids) => {
  const id = (ids || ImmutableList()).find(item => item !== null);

  return id === undefined ? null : id;
};

const createTimelineSplit = (state, sourceTimeline, splitTimeline, anchorId) => {
  if (!sourceTimeline || !splitTimeline || state.getIn([sourceTimeline, 'splitTimelineId'])) {
    return state;
  }

  const source = state.get(sourceTimeline, initialTimeline);
  const items = source.get('items', ImmutableList());
  const selected = initialHistoryWindow(items, anchorId, source.get('hasMore', true));

  const history = initialTimeline.merge({
    items: ImmutableList(selected.items),
    pendingItems: ImmutableList(),
    unread: 0,
    online: false,
    isLoading: false,
    hasMore: selected.window.hasOlder && selected.window.older.status === 'open',
    isPartial: source.get('isPartial', false),
    top: false,
    splitBoundaryId: firstStatusId(items),
    window: fromJS(selected.window),
  });

  return state
    .set(splitTimeline, history)
    .setIn([sourceTimeline, 'splitTimelineId'], splitTimeline)
    .deleteIn([sourceTimeline, 'splitReturnAnchor']);
};

const freshStatusIds = (source, history) => {
  const boundaryId = history.get('splitBoundaryId', null);
  const historyIds = new Set(history.get('items', ImmutableList()).filter(id => id !== null).toArray());
  const seen = new Set();
  const fresh = [];

  source.get('pendingItems', ImmutableList()).concat(source.get('items', ImmutableList())).forEach(id => {
    if (id === null || seen.has(id) || historyIds.has(id)) {
      return;
    }

    if (boundaryId === null || compareId(id, boundaryId) > 0) {
      seen.add(id);
      fresh.push(id);
    }
  });

  return ImmutableList(fresh);
};

const keepLiveTimeline = (source, liveAtTop) => {
  const items = uniqWithoutNull(
    source.get('pendingItems', ImmutableList())
      .concat(source.get('items', ImmutableList())),
  );

  return source.withMutations(map => {
    map.set('items', items);
    map.set('pendingItems', ImmutableList());
    map.set('unread', 0);
    map.set('top', !!liveAtTop);
    map.delete('splitTimelineId');
  });
};

const openAccountContext = (state, action) => {
  if (typeof action.timeline !== 'string' || action.timeline.indexOf(ACCOUNT_CONTEXT_PREFIX) !== 0) {
    return state;
  }

  if (action.preserveItems) {
    const existing = state.get(action.timeline);

    if (existing && existing.get('contextHost') === true && existing.get('window')) {
      return state.set(action.timeline, existing.set('contextSource', action.source));
    }
  }

  if (!action.window) {
    return state;
  }

  return state.set(action.timeline, initialTimeline.merge({
    contextHost: true,
    contextSource: action.source,
    items: ImmutableList(),
    pendingItems: ImmutableList(),
    unread: 0,
    online: false,
    isLoading: false,
    hasMore: true,
    top: false,
    window: fromJS(action.window),
  }));
};

const closeAccountContext = (state, action) => {
  if (state.getIn([action.timeline, 'contextHost']) !== true) {
    return state;
  }

  return state.delete(action.timeline);
};

const destroyTimelineSplit = (state, action) => {
  const { sourceTimeline, splitTimeline, keep, liveAtTop } = action;
  const source = state.get(sourceTimeline, initialTimeline);
  const history = state.get(splitTimeline);
  const active = source.get('splitTimelineId') === splitTimeline;

  if (!history || !active) {
    let next = state;

    if (active) {
      next = next.update(sourceTimeline, initialTimeline, map => map.delete('splitTimelineId'));
    }

    return next.delete(splitTimeline);
  }

  if (source.get('isPartial')) {
    return state.withMutations(mutable => {
      mutable.update(sourceTimeline, initialTimeline, map => map.delete('splitTimelineId'));
      mutable.delete(splitTimeline);
    });
  }

  if (keep === TIMELINE_SPLIT_KEEP_LIVE) {
    return state.withMutations(mutable => {
      mutable.update(sourceTimeline, initialTimeline, map => keepLiveTimeline(map, liveAtTop));
      mutable.delete(splitTimeline);
    });
  }

  const windowState = history.get('window');
  const kept = windowState ? keptHistoryItems(source.get('items'), history.get('items'), source.get('hasMore', true), windowState) : null;
  const restoredItems = kept ? ImmutableList(kept.items) : history.get('items', ImmutableList());
  const pendingItems = freshStatusIds(source, history);

  return state.withMutations(mutable => {
    mutable.update(sourceTimeline, initialTimeline, map => map.withMutations(inner => {
      inner.set('items', restoredItems);
      inner.set('pendingItems', pendingItems);
      inner.set('unread', pendingItems.size);
      inner.set('hasMore', kept ? kept.hasMore : history.get('hasMore', true));
      inner.set('isPartial', history.get('isPartial', false));
      inner.set('online', source.get('online', false));
      inner.delete('splitTimelineId');

      if (pendingItems.size > 0) {
        inner.set('top', false);
      }
    }));

    mutable.delete(splitTimeline);
  });
};

const dropIds = (list, blocked) => (list || ImmutableList()).filter(id => !blocked.has(id));

// Membership changes one timeline. Unread and scroll position stay put.
// Inserted ids are history inside the loaded range, not a fresh top.
const applyExternalReconcile = (state, timeline, removeIds, insertIds, seed) => {
  if (!timeline || !state.has(timeline)) {
    return state;
  }

  const blocked = new Set(removeIds || []);
  const patch = (map, allowSeed) => {
    let items = dropIds(map.get('items', ImmutableList()), blocked);
    const pending = dropIds(map.get('pendingItems', ImmutableList()), blocked);

    if (insertIds && insertIds.length) {
      items = ImmutableList(placeReconcileIds(items.toArray(), insertIds, {
        seed: allowSeed,
        extendExhaustedTail: map.get('hasMore') === false,
      }).items);
    }

    let next = map.set('items', items).set('pendingItems', pending);

    if (next.get('window')) {
      next = syncHistoryEdges(next);
    }

    return next;
  };

  let next = state.update(timeline, map => patch(map, seed === true));
  const splitTimeline = next.getIn([timeline, 'splitTimelineId']);

  if (splitTimeline && next.has(splitTimeline)) {
    next = next.update(splitTimeline, map => patch(map, false));
  }

  return next;
};

const clearExternalView = (state, timeline) => {
  if (!timeline || !state.has(timeline)) {
    return state;
  }

  const blank = (map) => {
    let next = map.set('items', ImmutableList()).set('pendingItems', ImmutableList()).set('unread', 0);

    if (next.get('window')) {
      next = syncHistoryEdges(next);
    }

    return next;
  };

  let next = state.update(timeline, blank);
  const splitTimeline = next.getIn([timeline, 'splitTimelineId']);

  if (splitTimeline && next.has(splitTimeline)) {
    next = next.update(splitTimeline, blank);
  }

  return next;
};

export default function timelines(state = initialState, action) {
  switch(action.type) {
  case TIMELINE_LOAD_PENDING:
    if (isStaleSplitTimeline(state, action.timeline) || state.getIn([action.timeline, 'window'])) {
      return state;
    }

    return state.update(action.timeline, initialTimeline, map =>
      map.update('items', list => map.get('pendingItems').concat(list.take(40))).set('pendingItems', ImmutableList()).set('unread', 0));
  case TIMELINE_EXPAND_REQUEST:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, map => map.set('isLoading', true).set('paginationError', false));
  case TIMELINE_EXPAND_FAIL:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, map => map.set('isLoading', false).set('paginationError', true));
  case TIMELINE_EXPAND_SUCCESS: {
    if (isStaleSplitTimeline(state, action.timeline)) {
      return state;
    }

    if (state.getIn([action.timeline, 'window'])) {
      return state.update(action.timeline, initialTimeline, timeline => succeedExpandedHistory(timeline, {
        ...action,
        statuses: fromJS(action.statuses),
      }) || timeline);
    }

    return expandNormalizedTimeline(state, action.timeline, fromJS(action.statuses), action.next, action.partial, action.isLoadingRecent, action.usePendingItems, action.keepHeadGap);
  }
  case WINDOW_HISTORY_REQUEST:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, timeline => requestHistory(timeline, action));
  case WINDOW_HISTORY_SUCCESS:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, timeline => succeedHistory(timeline, {
      ...action,
      statuses: fromJS(action.statuses),
    }));
  case WINDOW_HISTORY_FAIL:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, timeline => failHistory(timeline, action));
  case WINDOW_HISTORY_ANCHOR:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, timeline => placeHistoryAnchor(timeline, action.anchorId));
  case WINDOW_SEEK_BEGIN:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, timeline => noteHistoryResumeOnSeek(beginSeekState(timeline, action), action));
  case WINDOW_SEEK_FAIL:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, timeline => noteHistoryResumeOnSeek(failSeekState(timeline, action), action));
  case WINDOW_SEEK_COMMIT:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, timeline => noteHistoryResumeOnSeek(commitSeekState(timeline, action), action));
  case WINDOW_SEEK_SCROLL:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, timeline => noteHistoryResumeOnSeek(settleSeekScroll(timeline, action), action));
  case WINDOW_SEEK_POINT:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, timeline => noteHistoryResumeOnSeek(pointLoadedSeek(timeline, action), action));
  case WINDOW_SEEK_RESTORE:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, timeline => noteHistoryResumeOnSeek(restoreJumpWindow(timeline, action), action));
  case HISTORY_RESUME_BEGIN:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, timeline => beginHistoryResume(timeline, action));
  case HISTORY_RESUME_SETTLE:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, timeline => settleHistoryResume(timeline, action));
  case HISTORY_RESUME_CANCEL:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, timeline => cancelHistoryResumeState(timeline, action));
  case TIMELINE_EXTERNAL_RECONCILE:
    return applyExternalReconcile(state, action.timeline, action.removeIds, action.insertIds, action.seed === true);
  case TIMELINE_EXTERNAL_CLEAR_VIEW:
    return clearExternalView(state, action.timeline);
  case TIMELINE_UPDATE:
    return isStaleSplitTimeline(state, action.timeline) ? state : updateTimeline(state, action.timeline, fromJS(action.status), action.usePendingItems, action.retainFullscreenHistory);
  case TIMELINE_DELETE:
    return deleteStatus(state, action.id, action.references);
  case TIMELINE_EXPIRE:
    return expireStatus(state, action.id, action.references, action.accountId);
  case TIMELINE_CLEAR:
    return clearTimeline(state, action.timeline);
  case RELATIONSHIPS_FETCH_SUCCESS:
    if (!action.historyRequest || !action.blockStatuses) return state;

    return action.confirmedBlocks.reduce((result, relationship) => filterTimelines(result, relationship, action.blockStatuses), state);
  case ACCOUNT_BLOCK_SUCCESS:
  case ACCOUNT_MUTE_SUCCESS:
    return filterTimelines(state, action.relationship, action.statuses);
  case ACCOUNT_UNFOLLOW_SUCCESS:
  case ACCOUNT_UNSUBSCRIBE_SUCCESS:
    state = filterTimeline('home', state, action.relationship, action.statuses);
    state = filterTimeline('limited', state, action.relationship, action.statuses);

    ['home', 'limited'].forEach(sourceTimeline => {
      const splitTimelineId = state.getIn([sourceTimeline, 'splitTimelineId']);

      if (splitTimelineId) {
        state = filterTimeline(splitTimelineId, state, action.relationship, action.statuses);

        if (state.getIn([splitTimelineId, 'window'])) {
          state = state.update(splitTimelineId, syncHistoryEdges);
        }
      }
    });

    return state;
  case ACCOUNT_CONTEXT_OPEN:
    return openAccountContext(state, action);
  case ACCOUNT_CONTEXT_CLOSE:
    return closeAccountContext(state, action);
  case TIMELINE_SPLIT_CREATE:
    return createTimelineSplit(state, action.sourceTimeline, action.splitTimeline, action.anchorId);
  case TIMELINE_SPLIT_DESTROY:
    return destroyTimelineSplit(state, action);
  case TIMELINE_SPLIT_SAVE_RETURN_ANCHOR:
    return state.update(action.timeline, initialTimeline, map => map.set('splitReturnAnchor', ImmutableMap(action.anchor)));
  case TIMELINE_SPLIT_CLEAR_RETURN_ANCHOR:
    return state.update(action.timeline, initialTimeline, map => map.delete('splitReturnAnchor'));
  case TIMELINE_SCROLL_TOP:
    return isStaleSplitTimeline(state, action.timeline) ? state : updateTop(state, action.timeline, action.top);
  case TIMELINE_CONNECT:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(action.timeline, initialTimeline, map => map.set('online', true));
  case TIMELINE_DISCONNECT:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(
      action.timeline,
      initialTimeline,
      map => map.set('online', false).update(action.usePendingItems ? 'pendingItems' : 'items', items => items.first() ? items.unshift(null) : items),
    );
  case TIMELINE_MARK_AS_PARTIAL:
    return isStaleSplitTimeline(state, action.timeline) ? state : state.update(
      action.timeline,
      initialTimeline,
      map => map.set('isPartial', true).set('items', ImmutableList()).set('pendingItems', ImmutableList()).set('unread', 0).delete('splitReturnAnchor'),
    );
  default:
    return state;
  }
};
