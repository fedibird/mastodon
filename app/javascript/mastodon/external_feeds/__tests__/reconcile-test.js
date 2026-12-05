jest.mock('react-intl', () => ({
  defineMessages: messages => messages,
}));

import { List as ImmutableList, Map as ImmutableMap } from 'immutable';

import {
  budgetChunks,
  commitHistoryPage,
  ensureHistoryEntry,
  freezeHistoryScope,
  nextHistoryCursor,
  nextHistoryTasks,
  parseControl,
  placeReconcileIds,
  planMembership,
  responsePreservesDisplayed,
  spliceHistory,
} from '../reconcile';
import { createExternalFeedSession } from '../session';
import timelines from '../../reducers/timelines';
import mixTimelines from '../../reducers/mix_timelines';
import { TIMELINE_EXTERNAL_RECONCILE } from '../../actions/timelines';
import { MIX_EXTERNAL_RECONCILE } from '../../actions/mix_timelines';

const control = (statusId, revision = '4') => ({
  version: 1,
  reason: 'source_deleted',
  targets: [{ type: 'home' }],
  feed_routes_revision: revision,
  subscription_id: '9',
  status_id: statusId,
  delivery: { route_id: 'should-stay-out' },
});

describe('external feed reconcile', () => {
  it('keeps two statuses that share a feed_routes_revision', () => {
    const first = parseControl(control('10'));
    const second = parseControl(control('11'));

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.statusId).toBe('10');
    expect(second.statusId).toBe('11');
    expect(first.revision).toBe(second.revision);
    expect(JSON.stringify(first)).not.toContain('route_id');

    const session = createExternalFeedSession();
    const token = session.open('home', { targets: [{ type: 'home' }] });
    const shot = session.snapshot('home', token, {});

    session.noteControl(first);
    expect(session.accept(shot).ok).toBe(false);
    const again = session.snapshot('home', token, {});

    session.noteControl(second);
    expect(session.accept(again).ok).toBe(false);
  });

  it('does not remove an id whose stream clock moved after the request, or an unknown row', () => {
    const planned = planMembership({
      rows: [
        { id: '10', outcome: 'not_in_source' },
        { id: '11', outcome: 'not_found' },
        { id: '12', outcome: 'unknown', reason: 'outside_retained_range' },
        { id: '13', outcome: 'member' },
        { id: '14', outcome: 'unknown', reason: 'feed_regenerating' },
      ],
      movedSince: (id) => id === '10',
    });

    expect(planned.removeIds).toEqual(['11']);
    expect(planned.staleIds).toEqual(['10', '14']);
    expect(planned.checkedIds).toEqual(['11', '12', '13']);
    expect(responsePreservesDisplayed(206)).toBe(true);
    expect(responsePreservesDisplayed(429)).toBe(true);
    expect(responsePreservesDisplayed(200)).toBe(false);
  });

  it('keeps a pre-request epoch and rejects only a clock that moves during the request', () => {
    const session = createExternalFeedSession();

    session.noteStatus('90');
    const marker = session.streamMarker();

    expect(session.statusMovedSince('90', marker)).toBe(false);
    expect(session.statusMovedSince('91', marker)).toBe(false);
    session.noteStatus('90');
    expect(session.statusMovedSince('90', marker)).toBe(true);
    expect(session.statusEpoch('90')).toBe(2);
  });

  it('inserts only inside a loaded run and keeps ids above 2^53 as strings', () => {
    const inside = spliceHistory(['9007199254740995', '9007199254740990'], ['9007199254740993', '9007199254740996', '9007199254740989']);
    const gapped = spliceHistory(['100', null, '80'], ['90']);

    expect(inside.inserted).toEqual(['9007199254740993']);
    expect(inside.items).toEqual(['9007199254740995', '9007199254740993', '9007199254740990']);
    expect(gapped.inserted).toEqual([]);
    expect(gapped.items).toEqual(['100', null, '80']);

    expect(placeReconcileIds([], ['90', '100'], { seed: true }).items).toEqual(['100', '90']);
    expect(placeReconcileIds(['50'], ['40', '60']).items).toEqual(['50', '40']);
    expect(placeReconcileIds(['100', null, '80'], ['90']).inserted).toEqual([]);
    expect(placeReconcileIds([null], ['90'], { seed: true }).inserted).toEqual([]);
  });

  it('walks past the first budget instead of repeating the head', () => {
    const ids = Array.from({ length: 401 }, (_value, index) => String(index + 1));
    const checked = new Set();
    const first = budgetChunks(ids.filter(id => !checked.has(id)), 50, 4);

    first.chunks.forEach(chunk => chunk.forEach(id => checked.add(id)));
    const second = budgetChunks(ids.filter(id => !checked.has(id)), 50, 4);

    expect(first.chunks).toHaveLength(4);
    expect(first.remaining).toBe(true);
    expect(second.chunks[0][0]).toBe('201');
    expect(second.remaining).toBe(true);
    second.chunks.forEach(chunk => chunk.forEach(id => checked.add(id)));
    const third = budgetChunks(ids.filter(id => !checked.has(id)), 50, 4);

    expect(third.chunks).toHaveLength(1);
    expect(third.chunks[0]).toEqual(['401']);
    expect(third.remaining).toBe(false);
    expect(nextHistoryCursor({ empty: false, ids: ['100', '80'], oldest: '80' }, [{ id: '70' }], 40).done).toBe(true);
    expect(nextHistoryCursor({ empty: true, ids: [] }, [{ id: '70' }, { id: '60' }], 40).done).toBe(true);
  });

  it('removes and inserts on one timeline without changing unread', () => {
    const state = ImmutableMap({
      home: ImmutableMap({
        unread: 4,
        top: true,
        items: ImmutableList(['40', '30', '10']),
        pendingItems: ImmutableList(['30']),
      }),
      direct: ImmutableMap({
        items: ImmutableList(['10']),
        pendingItems: ImmutableList(),
      }),
    });
    const next = timelines(state, {
      type: TIMELINE_EXTERNAL_RECONCILE,
      timeline: 'home',
      removeIds: ['30'],
      insertIds: ['20'],
    });

    expect(next.getIn(['home', 'items']).toArray()).toEqual(['40', '20', '10']);
    expect(next.getIn(['home', 'pendingItems']).toArray()).toEqual([]);
    expect(next.getIn(['home', 'unread'])).toBe(4);
    expect(next.getIn(['home', 'top'])).toBe(true);
    expect(next.getIn(['direct', 'items']).toArray()).toEqual(['10']);
  });

  it('drops one mix source and leaves the status on the other', () => {
    const state = ImmutableMap({
      col: ImmutableMap({
        sessionId: 's',
        definitionFingerprint: 'fp',
        deletedStatusIds: ImmutableList(),
        pendingStatusIds: ImmutableList(['2']),
        sources: ImmutableMap({
          home: ImmutableMap({ ids: ImmutableList(['1', '2']) }),
          list: ImmutableMap({ ids: ImmutableList(['2', '3']) }),
        }),
      }),
    });
    const next = mixTimelines(state, {
      type: MIX_EXTERNAL_RECONCILE,
      columnKey: 'col',
      sourceKey: 'home',
      sessionId: 's',
      definitionFingerprint: 'fp',
      removeIds: ['2'],
    });

    expect(next.getIn(['col', 'sources', 'home', 'ids']).toArray()).toEqual(['1']);
    expect(next.getIn(['col', 'sources', 'list', 'ids']).toArray()).toEqual(['2', '3']);
    expect(next.getIn(['col', 'pendingStatusIds']).toArray()).toEqual(['2']);
    expect(next.getIn(['col', 'deletedStatusIds']).toArray()).toEqual([]);
  });

  it('keeps a walked span when the head id changes and continues below the cursor', () => {
    const history = {};
    const entry = ensureHistoryEntry(history, 'live');
    const items = ['300', '200', '100'];

    freezeHistoryScope(entry, items);
    const first = nextHistoryTasks(entry, items);

    expect(first).toEqual([{ kind: 'walk', cursor: '300', bound: '100', oldest: '100' }]);
    commitHistoryPage(entry, first[0], [{ id: '250' }, { id: '200' }], 2);

    const continued = nextHistoryTasks(entry, ['400', '300', '250', '200', '100']);

    expect(continued.map(task => task.cursor)).toEqual(['200']);
    expect(continued.map(task => task.cursor)).not.toContain('400');

    commitHistoryPage(entry, continued[0], [], 40);
    expect(nextHistoryTasks(entry, ['500', '300', '200', '100'])).toEqual([]);
  });

  it('audits every frozen span after a gap is joined and each singleton separately', () => {
    const history = {};
    const entry = ensureHistoryEntry(history, 'live');

    entry.frozen = [
      { upper: '300', lower: '200', empty: false, single: false },
      { upper: '100', lower: '50', empty: false, single: false },
    ];
    entry.covered = [{ lower: '200', upper: '300' }];

    const joined = nextHistoryTasks(entry, ['300', '200', '100', '50']);

    expect(joined.map(task => task.cursor)).toEqual(['100']);

    const singles = ensureHistoryEntry({}, 'singles');

    singles.frozen = [
      { upper: '40', lower: '40', empty: false, single: true },
      { upper: '10', lower: '10', empty: false, single: true },
    ];
    commitHistoryPage(singles, nextHistoryTasks(singles, ['40', null, '10'])[0], [], 40);

    expect(nextHistoryTasks(singles, ['40', null, '10']).map(task => task.cursor)).toEqual(['10']);
  });
});

describe('external feed pass policy', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('coalesces soft resumes and still rechecks on reconnect, the first fallback, and the 120s interval', () => {
    jest.useFakeTimers();
    let now = 1_000_000;

    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const session = createExternalFeedSession();
    const token = session.open('list:4', { targets: [{ type: 'list', id: '4' }] });

    expect(session.requestPass('list:4', 'soft')).toBe('start');
    session.noteSettled('list:4', token, session.snapshot('list:4', token, {}).stamp);
    const settledEpoch = session.snapshot('list:4', token, {}).passEpoch;

    expect(session.requestPass('list:4', 'soft')).toBe('skip');
    expect(session.snapshot('list:4', token, {}).passEpoch).toBe(settledEpoch);

    expect(session.requestPass('list:4', 'fallback')).toBe('start');
    const fallbackEpoch = session.snapshot('list:4', token, {}).passEpoch;

    expect(fallbackEpoch).toBe(settledEpoch + 1);
    session.noteSettled('list:4', token, session.snapshot('list:4', token, {}).stamp);
    expect(session.requestPass('list:4', 'fallback')).toBe('skip');

    expect(session.requestPass('list:4', 'recheck')).toBe('start');
    const reconnectEpoch = session.snapshot('list:4', token, {}).passEpoch;

    expect(session.requestPass('list:4', 'recheck')).toBe('start');
    expect(session.snapshot('list:4', token, {}).passEpoch).toBe(reconnectEpoch);
    session.noteSettled('list:4', token, session.snapshot('list:4', token, {}).stamp);
    expect(session.requestPass('list:4', 'recheck')).toBe('skip');
    expect(session.snapshot('list:4', token, {}).passEpoch).toBe(reconnectEpoch);
    session.noteOutage({ keys: ['list:4'] });
    expect(session.requestPass('list:4', 'recheck')).toBe('start');
    expect(session.snapshot('list:4', token, {}).passEpoch).toBe(reconnectEpoch + 1);
    session.noteSettled('list:4', token, session.snapshot('list:4', token, {}).stamp);

    now += 119000;
    expect(session.requestPass('list:4', 'soft')).toBe('skip');
    now += 1000;
    expect(session.requestPass('list:4', 'soft')).toBe('start');

    const ownerA = 'column-a';
    const ownerB = 'column-b';
    const shared = session.open('home', { owner: ownerA, targets: [{ type: 'home' }] });

    expect(session.open('home', { owner: ownerB, targets: [{ type: 'home' }] })).toBe(shared);
    expect(session.close('home', shared, ownerA)).toBe('held');
    expect(session.close('home', shared, ownerA)).toBe('absent');
    expect(session.snapshot('home', shared, {})).not.toBeNull();
    expect(session.close('home', shared, ownerB)).toBe('closed');
    expect(session.snapshot('home', shared, {})).toBeNull();
    expect(session.open('home', { owner: ownerA, targets: [{ type: 'list', id: '9' }] })).not.toBe(shared);
  });

  it('does not let a soft or fallback burst bump a running pass', () => {
    const session = createExternalFeedSession();
    const token = session.open('home', { targets: [{ type: 'home' }] });

    expect(session.claim('home', token)).toBe(true);

    for (let index = 0; index < 100; index += 1) {
      expect(session.requestPass('home', 'soft')).toBe('queued');
      expect(session.requestPass('home', 'fallback')).toBe('queued');
    }

    expect(session.snapshot('home', token, {}).passEpoch).toBe(0);
    expect(session.finish('home', token)).toEqual({ again: false, current: true });
  });

  it('keeps one fallback follow-up when an outage lands during the open pass', () => {
    jest.useFakeTimers();
    let now = 1_000_000;

    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const session = createExternalFeedSession();
    const token = session.open('list:4', { targets: [{ type: 'list', id: '4' }] });

    expect(session.claim('list:4', token)).toBe(true);
    session.noteOutage({ keys: ['list:4'] });

    for (let index = 0; index < 100; index += 1) {
      expect(session.requestPass('list:4', 'fallback')).toBe('queued');
    }

    expect(session.snapshot('list:4', token, {}).passEpoch).toBe(0);
    expect(session.finish('list:4', token)).toEqual({ again: false, current: true });
    session.noteSettled('list:4', token, session.snapshot('list:4', token, {}).stamp);
    expect(session.requestPass('list:4', 'fallback')).toBe('start');
    expect(session.snapshot('list:4', token, {}).passEpoch).toBe(1);
    session.noteSettled('list:4', token, session.snapshot('list:4', token, {}).stamp);
    expect(session.requestPass('list:4', 'fallback')).toBe('skip');
    now += 120000;
    expect(session.requestPass('list:4', 'fallback')).toBe('start');
  });

  it('does not repeat a fallback audit after a reconnect already covered the outage', () => {
    const session = createExternalFeedSession();
    const token = session.open('list:4', { targets: [{ type: 'list', id: '4' }] });

    expect(session.claim('list:4', token)).toBe(true);
    session.noteOutage({ keys: ['list:4'] });
    expect(session.requestPass('list:4', 'fallback')).toBe('queued');
    expect(session.requestPass('list:4', 'recheck')).toBe('queued');
    expect(session.snapshot('list:4', token, {}).passEpoch).toBe(1);
    expect(session.finish('list:4', token)).toEqual({ again: true, current: true });
    session.noteSettled('list:4', token, session.snapshot('list:4', token, {}).stamp);
    expect(session.requestPass('list:4', 'fallback')).toBe('skip');
    expect(session.snapshot('list:4', token, {}).passEpoch).toBe(1);
  });

  it('shares a view only when the deduped target sets are equal', () => {
    const session = createExternalFeedSession();
    const duplicated = session.open('list:4', {
      targets: [{ type: 'list', id: '4' }, { type: 'list', id: '4' }],
    });

    expect(session.open('list:4', {
      targets: [{ type: 'list', id: '5' }, { type: 'list', id: '4' }],
    })).not.toBe(duplicated);

    const ordered = session.open('home', {
      targets: [{ type: 'home' }, { type: 'list', id: '4' }],
    });

    expect(session.open('home', {
      targets: [{ type: 'list', id: '4' }, { type: 'home' }],
    })).toBe(ordered);
  });
});
