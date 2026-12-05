const flags = {
  hideDirectFromTimeline: false,
  hidePersonalFromTimeline: false,
  enableLimitedTimeline: true,
};

jest.mock('react-intl', () => ({
  defineMessages: messages => messages,
}));

jest.mock('../../initial_state', () => ({
  get me () {
    return '1';
  },
  get enableLimitedTimeline () {
    return flags.enableLimitedTimeline;
  },
  get hideDirectFromTimeline () {
    return flags.hideDirectFromTimeline;
  },
  get hidePersonalFromTimeline () {
    return flags.hidePersonalFromTimeline;
  },
  get isAdministrator () {
    return false;
  },
  get new_features_policy () {
    return 'tester';
  },
  get maxFrequentlyUsedEmojis () {
    return 0;
  },
}));

jest.mock('../../api', () => jest.fn());

jest.mock('../importer', () => ({
  importFetchedStatuses: (statuses) => ({ type: 'STATUSES_IMPORT', statuses }),
}));

import { List as ImmutableList, Map as ImmutableMap } from 'immutable';

import api from '../../api';
import { externalFeedSession } from '../../external_feeds/session';
import timelines from '../../reducers/timelines';
import {
  discardExternalFeedSessionForTests,
  openExternalFeedView,
  receiveExternalFeedChanged,
  resumeExternalFeedViews,
} from '../external_feeds';
import { TIMELINE_EXTERNAL_RECONCILE } from '../timelines';

const LIST = 'list:4';
const PAGE = 40;

const heldIds = (length, newest) => Array.from({ length }, (_value, index) => String(newest - index));

const members = (ids, outcome = 'member') => ({
  status: 200,
  data: {
    outcome: 'complete',
    results: (ids || []).map(id => ({ id, outcome })),
  },
});

const historyPage = (maxId, floor) => {
  const page = [];
  let cursor = Number(maxId) - 1;

  while (page.length < PAGE && cursor >= Number(floor)) {
    page.push({ id: String(cursor) });
    cursor -= 1;
  }

  return page;
};

const drain = async () => {
  for (let step = 0; step < 30; step += 1) {
    await Promise.resolve();
  }
};

const countCalls = (calls, path) => calls.filter(call => call[0] === path);

describe('external feed reconcile budget', () => {
  let post;
  let get;
  let now;

  beforeEach(() => {
    now = 5_000_000;
    jest.useFakeTimers();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    post = jest.fn((_path, body) => Promise.resolve(members(body.ids || [])));
    get = jest.fn((path, config) => {
      if (path === '/api/v1/statuses') {
        return Promise.resolve({ status: 200, data: [] });
      }

      const maxId = config && config.params && config.params.max_id;

      return Promise.resolve({
        status: 200,
        data: maxId ? historyPage(maxId, 1) : [],
      });
    });
    api.mockImplementation(() => ({ post, get }));
    discardExternalFeedSessionForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
    discardExternalFeedSessionForTests();
  });

  const harness = (items, extra = {}) => {
    let state = ImmutableMap({
      externalFeeds: ImmutableMap({ permitted: extra.permitted === true }),
      timelines: ImmutableMap({
        [LIST]: ImmutableMap({
          items: ImmutableList(items),
          pendingItems: ImmutableList(),
          hasMore: true,
          unread: 3,
        }),
        home: ImmutableMap({
          items: ImmutableList(extra.homeItems || []),
          pendingItems: ImmutableList(),
          hasMore: true,
          unread: 1,
        }),
      }),
      statuses: ImmutableMap(extra.statuses || {}),
      settings: ImmutableMap({ mixes: ImmutableList() }),
      mix_timelines: ImmutableMap(),
    });
    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      if (action && action.type === TIMELINE_EXTERNAL_RECONCILE) {
        state = state.set('timelines', timelines(state.get('timelines'), action));
      }

      return action;
    };

    return {
      dispatch,
      listItems: () => state.getIn(['timelines', LIST, 'items']).toArray(),
      homeItems: () => state.getIn(['timelines', 'home', 'items']).toArray(),
      unread: () => state.getIn(['timelines', LIST, 'unread']),
      prepend: (id) => {
        state = state.updateIn(['timelines', LIST, 'items'], list => list.unshift(String(id)));
      },
    };
  };

  const settle = async () => {
    for (let cycle = 0; cycle < 30; cycle += 1) {
      await drain();
      now += 2000;
      jest.advanceTimersByTime(2000);
    }

    await drain();
  };

  const metrics = () => {
    const membership = countCalls(post.mock.calls, '/api/v1/timelines/membership');
    const bodies = countCalls(get.mock.calls, '/api/v1/statuses');
    const history = get.mock.calls.filter(call => call[0] === '/api/v1/timelines/list/4');
    const sent = membership.flatMap(call => call[1].ids.map(String));
    const cursors = history.map(call => (call[1] && call[1].params && call[1].params.max_id) || null);
    const duplicateCursors = cursors.filter((cursor, index) => cursor && cursors.indexOf(cursor) !== index);

    return {
      membershipPosts: membership.length,
      membershipIds: sent.length,
      uniqueMembershipIds: new Set(sent).size,
      bodyGets: bodies.length,
      bodyIds: bodies.flatMap(call => (call[1].params.id || [])).length,
      historyGets: history.length,
      duplicateMaxIds: duplicateCursors.length,
    };
  };

  it('audits 1000 held list ids once per pass and does not rescan when the head changes', async () => {
    const ids = heldIds(1000, 5000);
    const { dispatch, prepend, listItems, unread } = harness(ids, {
      permitted: false,
      statuses: { 5000: ImmutableMap({ visibility: 'external' }), 4999: ImmutableMap({ visibility: 'public' }) },
    });
    const token = dispatch(openExternalFeedView(LIST, { targets: [{ type: 'list', id: '4' }] }));

    await settle();
    const first = metrics();
    const epoch = externalFeedSession.snapshot(LIST, token, {}).passEpoch;
    const settled = externalFeedSession.snapshot(LIST, token, {}).settledPasses;

    expect(first.membershipPosts).toBe(20);
    expect(first.membershipIds).toBe(1000);
    expect(first.uniqueMembershipIds).toBe(1000);
    expect(first.bodyGets).toBe(1);
    expect(first.bodyIds).toBe(1);
    expect(first.historyGets).toBe(25);
    expect(first.duplicateMaxIds).toBe(0);
    expect(get.mock.calls.filter(call => call[0] === '/api/v1/timelines/list/4').every(call => (
      call[1].params.compact === true && call[1].params.limit === 40
    ))).toBe(true);
    expect(settled).toBe(1);
    expect(listItems()[0]).toBe('5000');
    expect(listItems()[listItems().length - 1]).toBe('4001');
    expect(unread()).toBe(3);

    prepend('5001');

    for (let index = 0; index < 10; index += 1) {
      dispatch(resumeExternalFeedViews({ cause: 'soft', keys: [LIST], targets: [{ type: 'list', id: '4' }] }));
    }

    await settle();

    for (let index = 0; index < 10; index += 1) {
      dispatch(resumeExternalFeedViews({ cause: 'soft', keys: [LIST], targets: [{ type: 'list', id: '4' }] }));
      await drain();
    }

    const afterSoft = metrics();

    expect(afterSoft).toEqual(first);
    expect(externalFeedSession.snapshot(LIST, token, {}).passEpoch).toBe(epoch);
    expect(externalFeedSession.snapshot(LIST, token, {}).settledPasses).toBe(1);

    for (let index = 0; index < 100; index += 1) {
      dispatch(resumeExternalFeedViews({ cause: 'soft', keys: [LIST] }));
    }

    await settle();
    expect(metrics()).toEqual(first);
    expect(externalFeedSession.snapshot(LIST, token, {}).passEpoch).toBe(epoch);

    now += 120000;
    dispatch(resumeExternalFeedViews({ cause: 'soft', keys: [LIST] }));
    await settle();
    const reaudit = metrics();

    expect(reaudit.membershipPosts).toBe(first.membershipPosts + 21);
    expect(reaudit.membershipIds).toBe(2001);
    expect(reaudit.uniqueMembershipIds).toBe(1001);
    expect(reaudit.historyGets).toBe(first.historyGets * 2);
    expect(reaudit.duplicateMaxIds).toBe(0);
    expect(externalFeedSession.snapshot(LIST, token, {}).settledPasses).toBe(2);
  });

  it('does not restart an in-flight pass for a soft burst, and a hard control does not wait', async () => {
    const ids = heldIds(80, 2000);
    let release;

    post.mockImplementation((_path, body) => {
      if (!release) {
        return new Promise(resolve => {
          release = () => resolve(members(body.ids || []));
        });
      }

      return Promise.resolve(members(body.ids || []));
    });
    const { dispatch } = harness(ids, { permitted: false });
    const token = dispatch(openExternalFeedView(LIST, { targets: [{ type: 'list', id: '4' }] }));

    await drain();
    const epoch = externalFeedSession.snapshot(LIST, token, {}).passEpoch;

    for (let index = 0; index < 100; index += 1) {
      dispatch(resumeExternalFeedViews({ cause: 'soft', keys: [LIST] }));
      dispatch(resumeExternalFeedViews({ cause: 'fallback', keys: [LIST] }));
    }

    expect(externalFeedSession.snapshot(LIST, token, {}).passEpoch).toBe(epoch);
    expect(post.mock.calls.length).toBe(1);
    release();
    await settle();
    const afterBurst = post.mock.calls.length;

    expect(externalFeedSession.snapshot(LIST, token, {}).passEpoch).toBe(epoch);
    expect(afterBurst).toBe(2);

    dispatch(receiveExternalFeedChanged({
      version: 1,
      reason: 'routes_updated',
      targets: [{ type: 'list', id: '4' }],
      feed_routes_revision: '9',
      subscription_id: '3',
    }));
    await settle();

    expect(post.mock.calls.length).toBe(afterBurst + 2);
    expect(externalFeedSession.snapshot(LIST, token, {}).settledPasses).toBe(2);
  });

  it('removes a not_found id from the list view and leaves another timeline', async () => {
    get.mockImplementation(() => Promise.resolve({ status: 200, data: [] }));
    post.mockImplementation((_path, body) => Promise.resolve({
      status: 200,
      data: {
        outcome: 'complete',
        results: ((body && body.ids) || []).map(id => ({ id, outcome: String(id) === '40' ? 'not_found' : 'member' })),
      },
    }));
    const { dispatch, listItems, homeItems, unread } = harness(['50', '40', '30'], {
      permitted: false,
      homeItems: ['40'],
    });

    dispatch(openExternalFeedView(LIST, { targets: [{ type: 'list', id: '4' }] }));
    await settle();

    expect(listItems()).toEqual(['50', '30']);
    expect(homeItems()).toEqual(['40']);
    expect(unread()).toBe(3);
    expect(countCalls(post.mock.calls, '/api/v1/timelines/membership').length).toBeGreaterThan(0);
    expect(countCalls(get.mock.calls, '/api/v1/timelines/list/4').length).toBeGreaterThan(0);
  });

  it('inserts only an interior late id and does not fill a null gap', async () => {
    post.mockImplementation((_path, body) => Promise.resolve(members(body.ids || [])));
    get.mockImplementation((path, config) => {
      const maxId = config && config.params && config.params.max_id;

      if (path === '/api/v1/timelines/list/4' && maxId === '80') {
        return Promise.resolve({ status: 200, data: [{ id: '70' }, { id: '60' }] });
      }

      if (path === '/api/v1/timelines/list/4' && maxId === '40') {
        return Promise.resolve({ status: 200, data: [{ id: '35' }] });
      }

      return Promise.resolve({ status: 200, data: [] });
    });
    const interior = harness(['80', '60', '40'], { permitted: false });

    interior.dispatch(openExternalFeedView(LIST, { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    expect(interior.listItems()).toEqual(['80', '70', '60', '40']);

    discardExternalFeedSessionForTests();
    get.mockImplementation((path, config) => {
      const maxId = config && config.params && config.params.max_id;

      if (path === '/api/v1/timelines/list/4' && maxId === '80') {
        return Promise.resolve({ status: 200, data: [{ id: '70' }] });
      }

      return Promise.resolve({ status: 200, data: [] });
    });
    const gapped = harness(['80', null, '40'], { permitted: false });

    gapped.dispatch(openExternalFeedView(LIST, { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    expect(gapped.listItems()).toEqual(['80', null, '40']);
  });
});
