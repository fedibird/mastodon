jest.mock('react-intl', () => ({
  defineMessages: messages => messages,
}));

jest.mock('../../locales', () => ({ getLocale: () => ({ messages: {} }) }));

jest.mock('../../initial_state', () => ({
  get me () {
    return '1';
  },
  get enableLimitedTimeline () {
    return true;
  },
  get hideDirectFromTimeline () {
    return false;
  },
  get hidePersonalFromTimeline () {
    return false;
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
jest.mock('../../stream', () => ({ connectStream: (channel, params, factory) => factory }));

jest.mock('../importer', () => ({
  importFetchedStatuses: (statuses) => ({ type: 'STATUSES_IMPORT', statuses }),
  importFetchedAccounts: () => ({ type: 'ACCOUNTS_IMPORT' }),
  importFilters: () => ({ type: 'FILTERS_IMPORT' }),
}));

import { List as ImmutableList, Map as ImmutableMap, fromJS } from 'immutable';

import api from '../../api';
import { normalizeSource, sourceKey } from '../../mix/source';
import mixTimelines from '../../reducers/mix_timelines';
import timelinesReducer from '../../reducers/timelines';
import { connectTimelineStream, disposeStreamingTimelineMembersForTests } from '../streaming';
import {
  discardExternalFeedSessionForTests,
  nextFeedOwner,
  noteExternalStatusStream,
  openExternalFeedView,
  closeExternalFeedView,
  receiveExternalFeedChanged,
  resumeExternalFeedViews,
  bindExternalFeedVisibility,
} from '../external_feeds';
import { externalFeedSession } from '../../external_feeds/session';
import { MIX_EXTERNAL_RECONCILE } from '../mix_timelines';
import { TIMELINE_EXTERNAL_RECONCILE } from '../timelines';

const drain = async () => {
  for (let step = 0; step < 40; step += 1) {
    await Promise.resolve();
  }
};

const listSource = (id) => normalizeSource({ type: 'list', id, params: {} }).source;

const idsFrom = (newest, length) => Array.from({ length }, (_value, index) => String(newest - index));

describe('external feed reconcile review', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    disposeStreamingTimelineMembersForTests();
    discardExternalFeedSessionForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
    disposeStreamingTimelineMembersForTests();
    discardExternalFeedSessionForTests();
  });

  it('checks each stable external body once across two mix sources and still finishes', async () => {
    const sourceA = listSource('4');
    const sourceB = listSource('5');
    const keyA = sourceKey(sourceA);
    const keyB = sourceKey(sourceB);
    const shared = '1850';
    const idsA = idsFrom(1900, 81);
    const idsB = idsFrom(1860, 81);
    const statuses = {};

    idsA.concat(idsB).forEach(id => {
      statuses[id] = ImmutableMap({ id, visibility: 'external' });
    });

    let state = ImmutableMap({
      externalFeeds: ImmutableMap({ permitted: true }),
      meta: ImmutableMap({ me: '1' }),
      settings: ImmutableMap({
        mixes: ImmutableList([fromJS({
          id: 'm1',
          version: 1,
          title: 'Desk',
          sources: [sourceA, sourceB],
        })]),
      }),
      statuses: ImmutableMap(statuses),
      mix_timelines: ImmutableMap({
        col: ImmutableMap({
          mixId: 'm1',
          sessionId: 's',
          definitionFingerprint: 'fp',
          sources: ImmutableMap({
            [keyA]: ImmutableMap({ ids: ImmutableList(idsA), hasMore: true, gap: false, partial: false }),
            [keyB]: ImmutableMap({ ids: ImmutableList(idsB), hasMore: true, gap: false, partial: false }),
          }),
        }),
      }),
    });
    const bodyIds = [];
    const history = [];

    api.mockImplementation(() => ({
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: {
          outcome: 'complete',
          results: (body.ids || []).map(id => ({ id, outcome: 'member' })),
        },
      }),
      get: (path, config) => {
        const params = (config && config.params) || {};

        if (path === '/api/v1/statuses') {
          (params.id || []).forEach(id => bodyIds.push(String(id)));
          return Promise.resolve({ status: 200, data: [] });
        }

        if (params.max_id) {
          history.push(String(params.max_id));
          const oldest = Number(params.max_id) - 40;
          const page = [];

          for (let id = Number(params.max_id) - 1; id >= oldest && page.length < 40; id -= 1) {
            page.push({ id: String(id) });
          }

          return Promise.resolve({ status: 200, data: { statuses: page, accounts: [] } });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
    }));

    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      if (action && (action.type === MIX_EXTERNAL_RECONCILE || String(action.type || '').indexOf('MIX_') === 0)) {
        state = state.set('mix_timelines', mixTimelines(state.get('mix_timelines'), action));
      }

      return action;
    };

    const token = dispatch(openExternalFeedView('mix:col', {
      targets: [{ type: 'list', id: '4' }, { type: 'list', id: '5' }],
    }));

    for (let cycle = 0; cycle < 12; cycle += 1) {
      await drain();
      jest.advanceTimersByTime(2000);
    }

    await drain();
    const counts = {};

    bodyIds.forEach(id => {
      counts[id] = (counts[id] || 0) + 1;
    });

    expect(bodyIds.length).toBe(new Set(bodyIds).size);
    expect(bodyIds.length).toBeGreaterThan(81);
    expect(counts[shared]).toBe(1);
    expect(history).toEqual(['1900', '1860', '1860', '1820']);
    expect(externalFeedSession.snapshot('mix:col', token, {}).settledPasses).toBe(1);

    const settledBodies = bodyIds.length;
    const settledHistory = history.length;

    jest.advanceTimersByTime(2000);
    await drain();
    expect(bodyIds.length).toBe(settledBodies);
    expect(history.length).toBe(settledHistory);
  });

  it('rechecks the first half after a later disconnect and coalesces one reconnect', async () => {
    const ids = idsFrom(80, 60);
    const statuses = {};

    ids.forEach(id => {
      statuses[id] = ImmutableMap({ id, visibility: 'public' });
    });

    let state = ImmutableMap({
      meta: ImmutableMap({ locale: 'en', me: '1' }),
      externalFeeds: ImmutableMap({ permitted: false }),
      settings: ImmutableMap({ home: ImmutableMap({ shows: ImmutableMap() }) }),
      timelines: ImmutableMap({
        home: fromJS({ items: ids, pendingItems: [], hasMore: true, online: true }),
        direct: fromJS({ items: ['80'], pendingItems: [], hasMore: true, online: true }),
        'list:4': fromJS({ items: ['15'], pendingItems: [], hasMore: true, online: true }),
      }),
      statuses: ImmutableMap(statuses),
      accounts: ImmutableMap(),
      relationships: ImmutableMap(),
      notifications: ImmutableMap(),
      markers: ImmutableMap(),
      polls: ImmutableMap(),
      filters: ImmutableMap(),
    });
    let held;
    let homePosts = 0;
    let phase = 'initial';
    const sent = [];
    const outcomeFor = (id) => (phase === 'recheck-b' && String(id) === '80' ? 'not_in_source' : 'member');

    api.mockImplementation(() => ({
      get: () => Promise.resolve({ status: 200, data: [] }),
      post: (_path, body) => {
        const posted = (body && body.ids) || [];

        posted.forEach(id => sent.push(String(id)));

        if (body && body.source === 'home' && phase === 'recheck-a') {
          homePosts += 1;

          if (homePosts === 2) {
            return new Promise(resolve => {
              held = () => resolve({
                status: 200,
                data: { outcome: 'complete', results: posted.map(id => ({ id, outcome: 'member' })) },
              });
            });
          }
        }

        return Promise.resolve({
          status: 200,
          data: { outcome: 'complete', results: posted.map(id => ({ id, outcome: outcomeFor(id) })) },
        });
      },
    }));

    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      if (action && action.type === TIMELINE_EXTERNAL_RECONCILE) {
        state = state.set('timelines', timelinesReducer(state.get('timelines'), action));
      }

      return action;
    };
    const token = dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    const home = connectTimelineStream('home', 'user', {})(dispatch, () => state);
    const list = connectTimelineStream('list:4', 'list', { list: '4' })(dispatch, () => state);
    const listToken = dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    expect(externalFeedSession.snapshot('home', token, {}).settledPasses).toBe(1);

    phase = 'recheck-a';
    home.onDisconnect();
    list.onDisconnect();
    home.onConnect();
    list.onConnect();
    await drain();
    const duringA = externalFeedSession.snapshot('home', token, {}).passEpoch;
    const listDuringA = externalFeedSession.snapshot('list:4', listToken, {}).passEpoch;

    expect(held).toEqual(expect.any(Function));
    expect(sent.filter(id => id === '80').length).toBe(2);

    phase = 'recheck-b';
    home.onDisconnect();
    list.onDisconnect();
    home.onConnect();
    const listAfterHome = externalFeedSession.snapshot('list:4', listToken, {}).passEpoch;

    expect(listAfterHome).toBe(listDuringA + 1);
    list.onConnect();
    expect(externalFeedSession.snapshot('home', token, {}).passEpoch).toBe(duringA + 1);
    expect(externalFeedSession.snapshot('list:4', listToken, {}).passEpoch).toBe(listAfterHome);
    home.onConnect();
    list.onConnect();
    expect(externalFeedSession.snapshot('home', token, {}).passEpoch).toBe(duringA + 1);
    expect(externalFeedSession.snapshot('list:4', listToken, {}).passEpoch).toBe(listAfterHome);

    held();
    await drain();
    jest.advanceTimersByTime(2000);
    await drain();

    expect(state.getIn(['timelines', 'home', 'items']).toArray()).not.toContain('80');
    expect(state.getIn(['timelines', 'direct', 'items']).toArray()).toEqual(['80']);
    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['15']);
    expect(externalFeedSession.snapshot('home', token, {}).settledPasses).toBe(2);
  });

  it('does not keep a retry after close and does not skip a halted hard pass', async () => {
    const ids = ['30', '20'];
    let state = ImmutableMap({
      externalFeeds: ImmutableMap({ permitted: false }),
      settings: ImmutableMap({ home: ImmutableMap({ shows: ImmutableMap() }) }),
      timelines: ImmutableMap({
        home: fromJS({ items: ids, pendingItems: [], hasMore: true }),
      }),
      statuses: ImmutableMap(),
    });
    let mode = 'ok';
    let posts = 0;
    let rejectHold = null;

    api.mockImplementation(() => ({
      get: () => Promise.resolve({ status: 200, data: [] }),
      post: () => {
        posts += 1;

        if (mode === 'hold-429') {
          return new Promise((_resolve, reject) => {
            rejectHold = () => reject({ response: { status: 429 } });
          });
        }

        if (mode === 'error') {
          return Promise.resolve({ status: 500, data: {} });
        }

        return Promise.resolve({
          status: 200,
          data: { outcome: 'complete', results: ids.map(id => ({ id, outcome: 'member' })) },
        });
      },
    }));

    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      return action;
    };
    const owner = nextFeedOwner();
    const token = dispatch(openExternalFeedView('home', { owner, targets: [{ type: 'home' }] }));

    await drain();
    const settled = externalFeedSession.snapshot('home', token, {}).settledPasses;

    expect(settled).toBe(1);
    mode = 'error';
    dispatch(receiveExternalFeedChanged({
      version: 1,
      reason: 'routes_updated',
      targets: [{ type: 'home' }],
      feed_routes_revision: '2',
      subscription_id: '1',
    }));
    await drain();
    expect(externalFeedSession.snapshot('home', token, {}).settledPasses).toBe(settled);
    expect(externalFeedSession.requestPass('home', 'soft')).toBe('start');

    mode = 'ok';
    dispatch(resumeExternalFeedViews({ cause: 'soft', keys: ['home'] }));
    await drain();

    mode = 'hold-429';
    dispatch(receiveExternalFeedChanged({
      version: 1,
      reason: 'source_deleted',
      targets: [{ type: 'home' }],
      feed_routes_revision: '3',
      subscription_id: '1',
      status_id: '30',
    }));
    await drain();
    dispatch(closeExternalFeedView('home', token, owner));
    const postsAtClose = posts;

    rejectHold();
    await drain();
    jest.advanceTimersByTime(2000);
    await drain();
    expect(posts).toBe(postsAtClose);
    expect(externalFeedSession.snapshot('home', token, {})).toBeNull();
  });

  it('advances an exhausted cursor when the full page is not inserted', async () => {
    let release;
    const calls = [];

    api.mockImplementation(() => ({
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
      get: (path, config) => {
        const maxId = config && config.params && config.params.max_id;

        calls.push(maxId ? String(maxId) : '');

        if (maxId === '60' && !release) {
          return new Promise(resolve => {
            release = resolve;
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
    }));

    let state = ImmutableMap({
      externalFeeds: ImmutableMap({ permitted: false }),
      settings: ImmutableMap({ home: ImmutableMap({ shows: ImmutableMap() }) }),
      timelines: ImmutableMap({
        'list:4': fromJS({ items: ['100', '60'], pendingItems: [], hasMore: false }),
      }),
      statuses: ImmutableMap({
        100: ImmutableMap({ visibility: 'public' }),
        60: ImmutableMap({ visibility: 'public' }),
      }),
    });
    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      if (action && action.type === TIMELINE_EXTERNAL_RECONCILE) {
        state = state.set('timelines', timelinesReducer(state.get('timelines'), action));
      }

      return action;
    };

    dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    const page = Array.from({ length: 40 }, (_value, index) => ({ id: String(59 - index) }));

    page.forEach(status => noteExternalStatusStream(status.id));
    release({ status: 200, data: page });
    await drain();
    jest.advanceTimersByTime(2000);
    await drain();

    expect(calls.filter(id => id === '60')).toHaveLength(1);
    expect(calls).toContain('20');
  });

  it('does not treat a new split pane as the previous pane', async () => {
    const calls = [];
    let release;

    api.mockImplementation(() => ({
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
      get: (_path, config) => {
        const maxId = config && config.params && config.params.max_id;

        calls.push(maxId ? String(maxId) : '');

        if (maxId === '300' && !release) {
          return new Promise(resolve => {
            release = () => resolve({ status: 200, data: [] });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
    }));

    let state = ImmutableMap({
      externalFeeds: ImmutableMap({ permitted: false }),
      settings: ImmutableMap({ home: ImmutableMap({ shows: ImmutableMap() }) }),
      timelines: ImmutableMap({
        'list:4': fromJS({ items: ['10'], pendingItems: [], hasMore: true, splitTimelineId: 'split-a' }),
        'split-a': fromJS({ items: ['300', '200'], pendingItems: [], hasMore: true }),
        'split-b': fromJS({ items: ['80', '70'], pendingItems: [], hasMore: true }),
      }),
      statuses: ImmutableMap(),
    });
    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      if (action && action.type === TIMELINE_EXTERNAL_RECONCILE) {
        state = state.set('timelines', timelinesReducer(state.get('timelines'), action));
      }

      return action;
    };

    dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    state = state.setIn(['timelines', 'list:4', 'splitTimelineId'], 'split-b');
    release();
    await drain();
    jest.advanceTimersByTime(2000);
    await drain();

    expect(calls.filter(id => id === '300')).toHaveLength(1);
    expect(calls).toContain('80');
  });

  it('continues the lower frozen span after a gap is joined', async () => {
    let release;
    const calls = [];

    api.mockImplementation(() => ({
      post: (_path, body) => new Promise(resolve => {
        release = () => resolve({
          status: 200,
          data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
        });
      }),
      get: (_path, config) => {
        const maxId = config && config.params && String(config.params.max_id);

        calls.push(maxId);

        if (maxId === '300') {
          return Promise.resolve({ status: 200, data: [{ id: '200' }] });
        }

        if (maxId === '100') {
          return Promise.resolve({ status: 200, data: [{ id: '75' }, { id: '50' }] });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
    }));

    let state = ImmutableMap({
      externalFeeds: ImmutableMap({ permitted: false }),
      settings: ImmutableMap({ home: ImmutableMap({ shows: ImmutableMap() }) }),
      timelines: ImmutableMap({
        'list:7': fromJS({ items: ['300', '200', null, '100', '50'], pendingItems: [], hasMore: true }),
      }),
      statuses: ImmutableMap(),
    });
    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      if (action && action.type === TIMELINE_EXTERNAL_RECONCILE) {
        state = state.set('timelines', timelinesReducer(state.get('timelines'), action));
      }

      return action;
    };
    const token = dispatch(openExternalFeedView('list:7', { targets: [{ type: 'list', id: '7' }] }));

    await drain();
    state = state.setIn(['timelines', 'list:7', 'items'], ImmutableList(['300', '200', '100', '50']));
    release();
    await drain();
    jest.advanceTimersByTime(2000);
    await drain();

    expect(calls).toContain('300');
    expect(calls).toContain('100');
    expect(state.getIn(['timelines', 'list:7', 'items']).toArray()).toEqual(['300', '200', '100', '75', '50']);
    expect(externalFeedSession.snapshot('list:7', token, {}).settledPasses).toBe(1);

    const done = calls.length;

    jest.advanceTimersByTime(2000);
    await drain();
    expect(calls.length).toBe(done);
  });

  it('does not settle when a membership result omits an id, then finishes on the next soft resume', async () => {
    let omit = true;
    let posts = 0;

    api.mockImplementation(() => ({
      get: () => Promise.resolve({ status: 200, data: [] }),
      post: (_path, body) => {
        posts += 1;
        const ids = (body.ids || []).filter(id => !omit || String(id) !== '20');

        return Promise.resolve({
          status: 200,
          data: { outcome: 'complete', results: ids.map(id => ({ id, outcome: 'member' })) },
        });
      },
    }));

    const state = ImmutableMap({
      externalFeeds: ImmutableMap({ permitted: false }),
      settings: ImmutableMap({ home: ImmutableMap({ shows: ImmutableMap() }) }),
      timelines: ImmutableMap({
        'list:8': fromJS({ items: ['30', '20'], pendingItems: [], hasMore: true }),
      }),
      statuses: ImmutableMap(),
    });
    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      return action;
    };
    const token = dispatch(openExternalFeedView('list:8', { targets: [{ type: 'list', id: '8' }] }));

    await drain();
    expect(externalFeedSession.snapshot('list:8', token, {}).settledPasses).toBe(0);
    expect(externalFeedSession.snapshot('list:8', token, {}).stamp).toBeTruthy();

    omit = false;
    const before = externalFeedSession.snapshot('list:8', token, {}).settledPasses;

    dispatch(resumeExternalFeedViews({ cause: 'soft', keys: ['list:8'] }));
    await drain();
    expect(posts).toBeGreaterThan(1);
    expect(externalFeedSession.snapshot('list:8', token, {}).settledPasses).toBe(before + 1);
  });

  it('does not let an older budget timer restart a halted hard pass', async () => {
    const ids = idsFrom(300, 250);
    let mode = 'ok';
    let posts = 0;

    api.mockImplementation(() => ({
      get: () => Promise.resolve({ status: 200, data: [] }),
      post: () => {
        posts += 1;

        if (mode === 'error') {
          return Promise.resolve({ status: 500, data: {} });
        }

        return Promise.resolve({
          status: 200,
          data: {
            outcome: 'complete',
            results: ids.slice((posts - 1) * 50, posts * 50).map(id => ({ id, outcome: 'member' })),
          },
        });
      },
    }));

    const state = ImmutableMap({
      externalFeeds: ImmutableMap({ permitted: false }),
      settings: ImmutableMap({ home: ImmutableMap({ shows: ImmutableMap() }) }),
      timelines: ImmutableMap({
        'list:9': fromJS({ items: ids, pendingItems: [], hasMore: true }),
      }),
      statuses: ImmutableMap(),
    });
    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      return action;
    };

    dispatch(openExternalFeedView('list:9', { targets: [{ type: 'list', id: '9' }] }));
    await drain();
    const afterBudget = posts;

    expect(afterBudget).toBe(4);
    mode = 'error';
    dispatch(receiveExternalFeedChanged({
      version: 1,
      reason: 'routes_updated',
      targets: [{ type: 'list', id: '9' }],
      feed_routes_revision: '4',
      subscription_id: '1',
    }));
    await drain();
    const afterHard = posts;

    jest.advanceTimersByTime(2000);
    await drain();
    expect(posts).toBe(afterHard);
    expect(posts).toBe(afterBudget + 1);
  });

  it('continues a joined mix span and does not settle a rejected history page', async () => {
    const source = listSource('4');
    const key = sourceKey(source);
    let release;
    let rejectPage = true;
    const calls = [];

    api.mockImplementation(() => ({
      post: (_path, body) => new Promise(resolve => {
        release = () => resolve({
          status: 200,
          data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
        });
      }),
      get: (_path, config) => {
        const maxId = config && config.params && String(config.params.max_id);

        calls.push(maxId);

        if (rejectPage) {
          return Promise.reject({ response: { status: 400 } });
        }

        if (maxId === '300') {
          return Promise.resolve({ status: 200, data: { statuses: [{ id: '200' }] } });
        }

        if (maxId === '100') {
          return Promise.resolve({ status: 200, data: { statuses: [{ id: '75' }, { id: '50' }] } });
        }

        return Promise.resolve({ status: 200, data: { statuses: [] } });
      },
    }));

    let state = ImmutableMap({
      externalFeeds: ImmutableMap({ permitted: true }),
      meta: ImmutableMap({ me: '1' }),
      settings: ImmutableMap({
        mixes: ImmutableList([fromJS({ id: 'm1', version: 1, title: 'Desk', sources: [source] })]),
      }),
      statuses: ImmutableMap(),
      mix_timelines: ImmutableMap({
        col: ImmutableMap({
          mixId: 'm1',
          sessionId: 's',
          definitionFingerprint: 'fp',
          sources: ImmutableMap({
            [key]: ImmutableMap({
              ids: ImmutableList(['300', '200', null, '100', '50']),
              hasMore: true,
              gap: false,
              partial: false,
            }),
          }),
        }),
      }),
    });
    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      if (action && action.type === MIX_EXTERNAL_RECONCILE) {
        state = state.set('mix_timelines', mixTimelines(state.get('mix_timelines'), action));
      }

      return action;
    };
    const token = dispatch(openExternalFeedView('mix:col', { targets: [{ type: 'list', id: '4' }] }));

    await drain();
    state = state.setIn(['mix_timelines', 'col', 'sources', key, 'ids'], ImmutableList(['300', '200', '100', '50']));
    release();
    await drain();
    expect(externalFeedSession.snapshot('mix:col', token, {}).settledPasses).toBe(0);

    rejectPage = false;
    dispatch(resumeExternalFeedViews({ cause: 'soft', keys: ['mix:col'] }));
    await drain();
    jest.advanceTimersByTime(2000);
    await drain();

    expect(calls).toContain('300');
    expect(calls).toContain('100');
    expect(state.getIn(['mix_timelines', 'col', 'sources', key, 'ids']).toArray()).toEqual(['300', '200', '100', '75', '50']);
    expect(externalFeedSession.snapshot('mix:col', token, {}).settledPasses).toBe(1);
  });

  it('retries a rejected 429 on the same pass and drops it after close', async () => {
    const ids = idsFrom(80, 60);
    let homePosts = 0;
    let historyGets = 0;
    let bodyGets = 0;

    api.mockImplementation(() => ({
      post: (_path, body) => {
        homePosts += 1;
        const posted = (body && body.ids) || [];

        if (homePosts === 2) {
          return Promise.reject({ response: { status: 429 } });
        }

        return Promise.resolve({
          status: 200,
          data: { outcome: 'complete', results: posted.map(id => ({ id, outcome: 'member' })) },
        });
      },
      get: (path) => {
        if (path === '/api/v1/statuses') {
          bodyGets += 1;

          if (bodyGets === 1) {
            return Promise.reject({ response: { status: 429 } });
          }

          return Promise.resolve({ status: 200, data: [] });
        }

        historyGets += 1;

        if (historyGets === 1) {
          return Promise.reject({ response: { status: 429 } });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
    }));

    const state = ImmutableMap({
      externalFeeds: ImmutableMap({ permitted: true }),
      settings: ImmutableMap({ home: ImmutableMap({ shows: ImmutableMap() }) }),
      timelines: ImmutableMap({
        'list:11': fromJS({ items: ids, pendingItems: [], hasMore: true }),
      }),
      statuses: ImmutableMap({ 80: ImmutableMap({ id: '80', visibility: 'external' }) }),
    });
    const dispatch = (action) => (typeof action === 'function' ? action(dispatch, () => state) : action);
    const token = dispatch(openExternalFeedView('list:11', { targets: [{ type: 'list', id: '11' }] }));

    await drain();
    expect(externalFeedSession.snapshot('list:11', token, {}).settledPasses).toBe(0);
    jest.advanceTimersByTime(2000);
    await drain();
    jest.advanceTimersByTime(2000);
    await drain();
    jest.advanceTimersByTime(2000);
    await drain();
    expect(homePosts).toBe(3);
    expect(bodyGets).toBe(2);
    expect(historyGets).toBe(2);
    expect(externalFeedSession.snapshot('list:11', token, {}).settledPasses).toBe(1);

    let rejectLate;
    let latePosts = 0;

    api.mockImplementation(() => ({
      post: () => {
        latePosts += 1;

        if (latePosts === 1) {
          return new Promise((_resolve, reject) => {
            rejectLate = () => reject({ response: { status: 429 } });
          });
        }

        return Promise.resolve({ status: 500, data: {} });
      },
      get: () => Promise.resolve({ status: 200, data: [] }),
    }));
    dispatch(receiveExternalFeedChanged({
      version: 1,
      reason: 'routes_updated',
      targets: [{ type: 'list', id: '11' }],
      feed_routes_revision: '8',
      subscription_id: '1',
    }));
    await drain();
    dispatch(receiveExternalFeedChanged({
      version: 1,
      reason: 'routes_updated',
      targets: [{ type: 'list', id: '11' }],
      feed_routes_revision: '9',
      subscription_id: '1',
    }));
    rejectLate();
    await drain();
    const afterHard = latePosts;

    jest.advanceTimersByTime(2000);
    await drain();
    expect(latePosts).toBe(afterHard);
  });

  it('removes answered mix rows before an incomplete membership batch settles', async () => {
    const sourceA = listSource('4');
    const sourceB = listSource('5');
    const keyA = sourceKey(sourceA);
    const keyB = sourceKey(sourceB);
    let pass = 0;

    api.mockImplementation(() => ({
      post: (_path, body) => {
        pass += 1;
        const ids = (body && body.ids) || [];
        const results = pass === 1
          ? [
            { id: '30', outcome: 'not_in_source' },
            { id: '25', outcome: 'not_visible' },
            { id: '99', outcome: 'not_found' },
          ]
          : ids.map(id => ({ id, outcome: String(id) === '20' ? 'not_found' : 'member' }));

        return Promise.resolve({ status: 200, data: { outcome: 'partial', results } });
      },
      get: () => Promise.resolve({ status: 200, data: { statuses: [] } }),
    }));

    let state = ImmutableMap({
      externalFeeds: ImmutableMap({ permitted: true }),
      meta: ImmutableMap({ me: '1' }),
      settings: ImmutableMap({
        mixes: ImmutableList([fromJS({
          id: 'm1',
          version: 1,
          title: 'Desk',
          sources: [sourceA, sourceB],
        })]),
      }),
      statuses: ImmutableMap(),
      mix_timelines: ImmutableMap({
        col: ImmutableMap({
          mixId: 'm1',
          sessionId: 's',
          definitionFingerprint: 'fp',
          sources: ImmutableMap({
            [keyA]: ImmutableMap({ ids: ImmutableList(['30', '25', '20']), hasMore: true, gap: false, partial: false }),
            [keyB]: ImmutableMap({ ids: ImmutableList(['30', '25']), hasMore: true, gap: false, partial: false }),
          }),
        }),
      }),
    });
    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      if (action && action.type === MIX_EXTERNAL_RECONCILE) {
        state = state.set('mix_timelines', mixTimelines(state.get('mix_timelines'), action));
      }

      return action;
    };
    const token = dispatch(openExternalFeedView('mix:col', {
      targets: [{ type: 'list', id: '4' }, { type: 'list', id: '5' }],
    }));

    await drain();
    expect(state.getIn(['mix_timelines', 'col', 'sources', keyA, 'ids']).toArray()).toEqual(['20']);
    expect(state.getIn(['mix_timelines', 'col', 'sources', keyB, 'ids']).toArray()).toEqual(['30', '25']);
    expect(externalFeedSession.snapshot('mix:col', token, {}).settledPasses).toBe(0);

    dispatch(resumeExternalFeedViews({ cause: 'soft', keys: ['mix:col'] }));
    await drain();
    expect(state.getIn(['mix_timelines', 'col', 'sources', keyA, 'ids']).toArray()).toEqual([]);
    expect(state.getIn(['mix_timelines', 'col', 'sources', keyB, 'ids']).toArray()).toEqual(['30', '25']);
    expect(externalFeedSession.snapshot('mix:col', token, {}).settledPasses).toBe(1);
  });

  it('does not finish history on a malformed 200 and clears retry timers on reset', async () => {
    let malformed = true;
    const calls = [];

    api.mockImplementation(() => ({
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
      get: (_path, config) => {
        calls.push(config && config.params && config.params.max_id);

        if (malformed) {
          return Promise.resolve({ status: 200, data: {} });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
    }));

    const state = ImmutableMap({
      externalFeeds: ImmutableMap({ permitted: false }),
      settings: ImmutableMap({ home: ImmutableMap({ shows: ImmutableMap() }) }),
      timelines: ImmutableMap({
        'list:12': fromJS({ items: ['40', '30'], pendingItems: [], hasMore: true }),
      }),
      statuses: ImmutableMap(),
    });
    const dispatch = (action) => (typeof action === 'function' ? action(dispatch, () => state) : action);
    const token = dispatch(openExternalFeedView('list:12', { targets: [{ type: 'list', id: '12' }] }));

    await drain();
    expect(externalFeedSession.snapshot('list:12', token, {}).settledPasses).toBe(0);

    malformed = false;
    dispatch(resumeExternalFeedViews({ cause: 'soft', keys: ['list:12'] }));
    await drain();
    expect(calls).toContain('40');
    expect(externalFeedSession.snapshot('list:12', token, {}).settledPasses).toBe(1);

    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');

    api.mockImplementation(() => ({
      post: () => Promise.reject({ response: { status: 429 } }),
      get: () => Promise.resolve({ status: 200, data: [] }),
    }));
    dispatch(receiveExternalFeedChanged({
      version: 1,
      reason: 'routes_updated',
      targets: [{ type: 'list', id: '12' }],
      feed_routes_revision: '2',
      subscription_id: '1',
    }));
    await drain();
    const retryHandles = setTimeoutSpy.mock.results
      .map((result, index) => (setTimeoutSpy.mock.calls[index][1] === 2000 ? result.value : null))
      .filter(value => value);

    expect(retryHandles.length).toBeGreaterThan(0);
    discardExternalFeedSessionForTests();
    retryHandles.forEach(handle => {
      expect(clearTimeoutSpy).toHaveBeenCalledWith(handle);
    });
    expect(clearTimeoutSpy.mock.calls.some(([value]) => value && value.stamp && value.timer)).toBe(false);
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
    jest.advanceTimersByTime(2000);
    await drain();
  });

  it('audits a disconnect once on the next fallback after the open pass settles', async () => {
    const ids = idsFrom(80, 60);
    const statuses = {};

    ids.forEach(id => {
      statuses[id] = ImmutableMap({ id, visibility: 'public' });
    });
    statuses['90'] = ImmutableMap({ id: '90', visibility: 'public' });

    let state = ImmutableMap({
      meta: ImmutableMap({ locale: 'en', me: '1' }),
      externalFeeds: ImmutableMap({ permitted: false }),
      settings: ImmutableMap({ home: ImmutableMap({ shows: ImmutableMap() }) }),
      timelines: ImmutableMap({
        'list:4': fromJS({ items: ids, pendingItems: [], hasMore: true, online: true }),
        direct: fromJS({ items: ['80'], pendingItems: [], hasMore: true, online: true }),
      }),
      statuses: ImmutableMap(statuses),
      accounts: ImmutableMap(),
      relationships: ImmutableMap(),
      notifications: ImmutableMap(),
      markers: ImmutableMap(),
      polls: ImmutableMap(),
      filters: ImmutableMap(),
    });
    let release = null;
    let posts = 0;
    let recover = false;

    api.mockImplementation(() => ({
      get: () => Promise.resolve({ status: 200, data: [] }),
      post: (_path, body) => {
        posts += 1;
        const posted = (body && body.ids) || [];
        const payload = {
          status: 200,
          data: {
            outcome: 'complete',
            results: posted.map(id => ({
              id,
              outcome: recover && String(id) === '80' ? 'not_in_source' : 'member',
            })),
          },
        };

        if (posts === 2) {
          return new Promise(resolve => {
            release = () => resolve(payload);
          });
        }

        return Promise.resolve(payload);
      },
    }));

    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      if (action && action.type === TIMELINE_EXTERNAL_RECONCILE) {
        state = state.set('timelines', timelinesReducer(state.get('timelines'), action));
      }

      return action;
    };
    const list = connectTimelineStream('list:4', 'list', { list: '4' })(dispatch, () => state);
    const token = dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));

    await drain();
    expect(posts).toBe(2);
    expect(release).toEqual(expect.any(Function));
    expect(externalFeedSession.snapshot('list:4', token, {}).passEpoch).toBe(0);

    list.onDisconnect();

    for (let index = 0; index < 100; index += 1) {
      dispatch(resumeExternalFeedViews({
        cause: 'fallback',
        keys: ['list:4'],
        targets: [{ type: 'list', id: '4' }],
      }));
    }

    expect(externalFeedSession.snapshot('list:4', token, {}).passEpoch).toBe(0);
    expect(posts).toBe(2);
    release();
    await drain();
    expect(externalFeedSession.snapshot('list:4', token, {}).settledPasses).toBe(1);
    expect(externalFeedSession.snapshot('list:4', token, {}).passEpoch).toBe(0);
    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toContain('80');

    recover = true;
    state = state.setIn(
      ['timelines', 'list:4', 'items'],
      ImmutableList(['90']).concat(state.getIn(['timelines', 'list:4', 'items'])),
    );
    dispatch(resumeExternalFeedViews({
      cause: 'fallback',
      keys: ['list:4'],
      targets: [{ type: 'list', id: '4' }],
    }));
    await drain();
    expect(externalFeedSession.snapshot('list:4', token, {}).passEpoch).toBe(1);
    expect(externalFeedSession.snapshot('list:4', token, {}).settledPasses).toBe(2);
    expect(posts).toBe(4);
    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).not.toContain('80');
    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toContain('90');
    expect(state.getIn(['timelines', 'direct', 'items']).toArray()).toEqual(['80']);

    const afterRecovery = posts;

    dispatch(resumeExternalFeedViews({
      cause: 'fallback',
      keys: ['list:4'],
      targets: [{ type: 'list', id: '4' }],
    }));
    await drain();
    jest.advanceTimersByTime(2000);
    await drain();
    expect(posts).toBe(afterRecovery);
    expect(externalFeedSession.snapshot('list:4', token, {}).passEpoch).toBe(1);
  });

  it('lets a reconnect cover the outage before the next fallback', async () => {
    const ids = idsFrom(80, 60);
    const statuses = {};

    ids.forEach(id => {
      statuses[id] = ImmutableMap({ id, visibility: 'public' });
    });

    let state = ImmutableMap({
      meta: ImmutableMap({ locale: 'en', me: '1' }),
      externalFeeds: ImmutableMap({ permitted: false }),
      settings: ImmutableMap({ home: ImmutableMap({ shows: ImmutableMap() }) }),
      timelines: ImmutableMap({
        'list:4': fromJS({ items: ids, pendingItems: [], hasMore: true, online: true }),
      }),
      statuses: ImmutableMap(statuses),
      accounts: ImmutableMap(),
      relationships: ImmutableMap(),
      notifications: ImmutableMap(),
      markers: ImmutableMap(),
      polls: ImmutableMap(),
      filters: ImmutableMap(),
    });
    let release = null;
    let posts = 0;
    let recover = false;

    api.mockImplementation(() => ({
      get: () => Promise.resolve({ status: 200, data: [] }),
      post: (_path, body) => {
        posts += 1;
        const posted = (body && body.ids) || [];
        const payload = {
          status: 200,
          data: {
            outcome: 'complete',
            results: posted.map(id => ({
              id,
              outcome: recover && String(id) === '80' ? 'not_in_source' : 'member',
            })),
          },
        };

        if (posts === 2) {
          return new Promise(resolve => {
            release = () => resolve(payload);
          });
        }

        return Promise.resolve(payload);
      },
    }));

    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      if (action && action.type === TIMELINE_EXTERNAL_RECONCILE) {
        state = state.set('timelines', timelinesReducer(state.get('timelines'), action));
      }

      return action;
    };
    const list = connectTimelineStream('list:4', 'list', { list: '4' })(dispatch, () => state);
    const token = dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));

    await drain();
    list.onDisconnect();
    recover = true;
    list.onConnect();
    expect(externalFeedSession.snapshot('list:4', token, {}).passEpoch).toBe(1);
    release();
    await drain();
    const postsAfterReconnect = posts;

    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).not.toContain('80');
    dispatch(resumeExternalFeedViews({
      cause: 'fallback',
      keys: ['list:4'],
      targets: [{ type: 'list', id: '4' }],
    }));
    await drain();
    expect(posts).toBe(postsAfterReconnect);
    expect(externalFeedSession.snapshot('list:4', token, {}).passEpoch).toBe(1);
  });

  it('counts time the tab was already hidden when the listener binds', async () => {
    const pending = [];

    api.mockImplementation(() => ({
      post: (_path, body) => new Promise(resolve => {
        pending.push(() => resolve({
          status: 200,
          data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
        }));
      }),
      get: () => Promise.resolve({ status: 200, data: [] }),
    }));

    const state = ImmutableMap({
      externalFeeds: ImmutableMap({ permitted: false }),
      settings: ImmutableMap({ home: ImmutableMap({ shows: ImmutableMap() }) }),
      timelines: ImmutableMap({
        home: fromJS({ items: ['40'], pendingItems: [], hasMore: true }),
      }),
      statuses: ImmutableMap({
        '40': ImmutableMap({ id: '40', visibility: 'external' }),
      }),
    });
    const dispatch = (action) => (typeof action === 'function' ? action(dispatch, () => state) : action);
    let now = 1000;

    jest.spyOn(Date, 'now').mockImplementation(() => now);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    const token = dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));

    dispatch(bindExternalFeedVisibility());
    await drain();
    now = 111000;
    pending.shift()();
    await drain();
    expect(externalFeedSession.snapshot('home', token, {}).settledPasses).toBe(1);
    const epoch = externalFeedSession.snapshot('home', token, {}).passEpoch;

    now = 122000;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    await drain();
    expect(externalFeedSession.snapshot('home', token, {}).passEpoch).toBe(epoch + 1);
  });
});
