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
  get expandSpoilers () {
    return false;
  },
  get autoPlayEmoji () {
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

import zlib from 'zlib';

import { List as ImmutableList, Map as ImmutableMap, fromJS } from 'immutable';

import api from '../../api';
import { blockAccount, unblockAccount, ACCOUNT_BLOCK_FAIL, ACCOUNT_BLOCK_REQUEST, ACCOUNT_BLOCK_SUCCESS, ACCOUNT_FOLLOW_REQUEST, ACCOUNT_FOLLOW_SUCCESS, ACCOUNT_MUTE_SUCCESS, ACCOUNT_PIN_SUCCESS, ACCOUNT_SUBSCRIBE_FAIL, ACCOUNT_SUBSCRIBE_REQUEST, ACCOUNT_SUBSCRIBE_SUCCESS, ACCOUNT_UNBLOCK_REQUEST, ACCOUNT_UNBLOCK_SUCCESS, ACCOUNT_UNFOLLOW_FAIL, ACCOUNT_UNFOLLOW_REQUEST, ACCOUNT_UNFOLLOW_SUCCESS, ACCOUNT_UNMUTE_SUCCESS, ACCOUNT_UNPIN_SUCCESS, ACCOUNT_UNSUBSCRIBE_REQUEST, ACCOUNT_UNSUBSCRIBE_SUCCESS, RELATIONSHIPS_FETCH_SUCCESS } from '../accounts';
import { ACCOUNT_NOTIFICATIONS_FAIL, ACCOUNT_NOTIFICATIONS_REQUEST, ACCOUNT_NOTIFICATIONS_SUCCESS, toggleAccountNotification } from '../account_notifications';
import accountNotifications from '../../reducers/account_notifications';
import { ACCOUNT_NOTE_SUBMIT_SUCCESS } from '../account_notes';
import { DOMAIN_BLOCK_SUCCESS, DOMAIN_UNBLOCK_SUCCESS } from '../domain_blocks';
import { externalFeedSession } from '../../external_feeds/session';
import { ACCOUNTS_IMPORT, FILTERS_IMPORT, importFetchedAccounts, importFetchedStatuses, POLLS_IMPORT, STATUSES_IMPORT } from '../importer';
import { FILTERS_FETCH_SUCCESS } from '../filter_definitions';
import { FILTER_MATCHES_CLEAR, FILTER_MATCHES_REQUEST, FILTER_MATCHES_SUCCESS } from '../filter_matches';
import { makeGetStatus } from '../../selectors';
import accountsReducer from '../../reducers/accounts';
import filtersReducer from '../../reducers/filters';
import filterMatchesReducer from '../../reducers/filter_matches';
import { maintainFilterMatchContent } from '../../reducers/filter_match_lifecycle';
import pollsReducer from '../../reducers/polls';
import relationshipsReducer from '../../reducers/relationships';
import statusesReducer from '../../reducers/statuses';
import timelinesReducer from '../../reducers/timelines';
import {
  closeExternalFeedView,
  discardExternalFeedSessionForTests,
  invalidateExternalFeedView,
  noteExternalStatusStream,
  openExternalFeedView,
} from '../external_feeds';

const HOME_VISIBILITIES = ['public', 'unlisted', 'private', 'limited', 'direct', 'personal', 'external'];

const account = (id) => ({
  id: String(id),
  username: `user${id}`,
  acct: `user${id}`,
  display_name: `User ${id}`,
  note: '',
  followed_message: '',
  emojis: [],
  url: `https://example.test/@user${id}`,
  uri: `https://example.test/users/user${id}`,
});

const relationship = (id, extra = {}) => ({
  id: String(id),
  following: true,
  blocking: false,
  muting: false,
  domain_blocking: false,
  ...extra,
});

const status = (id, extra = {}) => ({
  id: String(id),
  content: extra.content || `<p>${id}</p>`,
  spoiler_text: '',
  visibility: 'public',
  created_at: '2020-01-01T00:00:00.000Z',
  emojis: [],
  media_attachments: [],
  account: extra.account || account(id),
  ...extra,
});

const compactStatus = (id, accountId, extra = {}) => status(id, {
  account: String(accountId),
  ...extra,
});

const hideFilter = {
  id: 'hide1',
  title: 'Spam',
  context: ['home'],
  filter_action: 'hide',
  expires_at: null,
};

const warnFilter = {
  id: 'warn1',
  title: 'Careful',
  context: ['home'],
  filter_action: 'warn',
  expires_at: null,
};

const poll = {
  id: 'p90',
  expires_at: null,
  expired: false,
  multiple: false,
  votes_count: 1,
  voters_count: 1,
  voted: false,
  own_votes: [],
  emojis: [],
  options: [{ title: 'Yes', votes_count: 1 }, { title: 'No', votes_count: 0 }],
};

const wave = {
  shortcode: 'wave',
  url: 'https://example.test/wave.png',
  static_url: 'https://example.test/wave.png',
  visible_in_picker: true,
};

const richCompactPage = () => {
  const accounts = ['9', '8', '7', '6', '5', '4', '3', '2', '1', '12', '11', '55', '99'].map(account);
  const referenced = [
    compactStatus('70', '7', { content: '<p>boost target</p>' }),
    compactStatus('50', '5', { content: '<p>quote target</p>' }),
    compactStatus('30', '3', { content: '<p>boost with quote</p>', quote: '15', quote_id: '15' }),
    compactStatus('20', '2', { content: '<p>own quote</p>' }),
    compactStatus('15', '1', { content: '<p>quote of boost</p>' }),
    compactStatus('99', '99', { content: '<p>orphan reference</p>' }),
  ];
  const statuses = [
    compactStatus('90', '9', {
      content: '<p>hello :wave:</p>',
      emojis: [wave],
      poll,
      filtered: [{ filter: hideFilter, keyword_matches: ['hello'] }],
    }),
    compactStatus('80', '8', {
      content: '<p>boost</p>',
      reblog: '70',
      filtered: [{ filter: warnFilter, keyword_matches: ['boost'] }],
    }),
    compactStatus('60', '6', {
      content: '<p>quote</p>',
      quote: '50',
      quote_id: '50',
      filtered: [{ filter: 'missing-filter', keyword_matches: ['quote'] }],
    }),
    compactStatus('55', '55', {
      content: '<p>missing quote</p>',
      quote: '54',
      quote_id: '54',
    }),
    compactStatus('40', '4', {
      content: '<p>boost and quote</p>',
      reblog: '30',
      quote: '20',
      quote_id: '20',
    }),
    compactStatus('12', '12', {
      content: '<p>same page</p>',
      quote: '11',
      quote_id: '11',
    }),
    compactStatus('11', '11', { content: '<p>primary target</p>' }),
  ];

  return {
    statuses,
    referenced_statuses: referenced,
    accounts,
    relationships: accounts.map(item => relationship(item.id, item.id === '99' ? { blocking: true, following: false } : {})),
  };
};

const nestStatus = (row, byId, seen = new Set()) => {
  if (!row || seen.has(row.id)) {
    return row;
  }

  seen.add(row.id);
  const copy = {
    ...row,
    account: account(row.account),
  };

  if (typeof copy.reblog === 'string') {
    copy.reblog = nestStatus(byId.get(copy.reblog), byId, seen);
  }

  if (typeof copy.quote === 'string') {
    copy.quote = nestStatus(byId.get(copy.quote), byId, seen);
  }

  return copy;
};

const richArrayPage = () => {
  const compact = richCompactPage();
  const byId = new Map(compact.statuses.concat(compact.referenced_statuses).map(row => [row.id, row]));

  return compact.statuses.map(row => nestStatus(row, byId));
};

const timelineRecord = (items, extra = {}) => ImmutableMap({
  items: ImmutableList(items),
  pendingItems: ImmutableList(extra.pendingItems || []),
  hasMore: extra.hasMore !== false,
  unread: extra.unread === undefined ? 3 : extra.unread,
  top: extra.top === true,
});

const shows = () => ImmutableMap({
  private: true,
  limited: true,
  direct: true,
  personal: true,
});

const drain = async () => {
  for (let step = 0; step < 40; step += 1) {
    await Promise.resolve();
  }
};

const importedStatusIds = (actions) => actions
  .filter(action => action && action.type === STATUSES_IMPORT)
  .flatMap(action => (action.statuses || []).map(row => String(row.id)));

describe('normal home and list history compact pages', () => {
  let now;

  beforeEach(() => {
    now = 5_000_000;
    jest.useFakeTimers();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    discardExternalFeedSessionForTests();
  });

  afterEach(() => {
    discardExternalFeedSessionForTests();
    jest.useRealTimers();
  });

  const settle = async () => {
    for (let cycle = 0; cycle < 8; cycle += 1) {
      await drain();
      now += 2000;
      jest.advanceTimersByTime(2000);
    }

    await drain();
  };

  const harness = ({ key, items, permitted = true, timelines = {}, statuses = {}, relationships = null, hasMore = true, pendingItems = [], unread = 3, top = false }) => {
    const timelineId = key;
    let state = ImmutableMap({
      externalFeeds: ImmutableMap({ permitted: permitted === true }),
      settings: ImmutableMap({ home: ImmutableMap({ shows: shows() }) }),
      timelines: ImmutableMap({
        [timelineId]: timelineRecord(items, { hasMore, pendingItems, unread, top }),
        ...timelines,
      }),
      statuses: ImmutableMap(statuses),
      accounts: ImmutableMap(),
      relationships: relationships || relationshipsReducer(undefined, { type: '@@INIT' }),
      polls: pollsReducer(undefined, { type: '@@INIT' }),
      filters: filtersReducer(undefined, { type: '@@INIT' }),
    });
    const actions = [];
    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      if (!action || !action.type) {
        return action;
      }

      actions.push(action);
      const previous = state;
      const filtersAction = action.type === FILTERS_IMPORT && state.getIn(['filterMatches', 'baseline']) === true
        ? { ...action, filters: [] }
        : action;

      state = state
        .set('accounts', accountsReducer(state.get('accounts'), action))
        .set('relationships', relationshipsReducer(state.get('relationships'), action))
        .set('account_notifications', accountNotifications(state.get('account_notifications'), action))
        .set('polls', pollsReducer(state.get('polls'), action))
        .set('filters', filtersReducer(state.get('filters'), filtersAction))
        .set('filterMatches', filterMatchesReducer(state.get('filterMatches'), action))
        .set('statuses', statusesReducer(state.get('statuses'), action))
        .set('timelines', timelinesReducer(state.get('timelines'), action));
      state = maintainFilterMatchContent(previous, state, action);

      return action;
    };

    return {
      dispatch,
      actions,
      read: () => state,
      replace: (recipe) => {
        state = recipe(state);
      },
    };
  };

  const mockApi = (handler) => {
    const get = jest.fn((path, config) => Promise.resolve(handler(path, config)));
    const post = jest.fn((_path, body) => Promise.resolve({
      status: 200,
      data: {
        outcome: 'complete',
        results: ((body && body.ids) || []).map(id => ({ id, outcome: 'member' })),
      },
    }));

    api.mockImplementation(() => ({ get, post }));

    return { get, post };
  };

  const historyCalls = (get, path) => get.mock.calls.filter(call => call[0] === path);

  const paramsOf = (call) => (call[1] && call[1].params) || {};

  it('requests compact history for a permitted home, a list, an empty seed, an interior, an exhausted tail, and a split', async () => {
    const home = harness({ key: 'home', items: ['100', '80'], permitted: true });
    const { get } = mockApi((path) => {
      if (path === '/api/v1/statuses') {
        return { status: 200, data: [] };
      }

      return { status: 200, data: [] };
    });

    home.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await settle();
    const homeCalls = historyCalls(get, '/api/v1/timelines/home');

    expect(homeCalls.length).toBeGreaterThan(0);
    homeCalls.forEach(call => {
      expect(paramsOf(call)).toEqual(expect.objectContaining({
        compact: true,
        limit: 40,
        max_id: '100',
        visibilities: HOME_VISIBILITIES,
      }));
      expect(paramsOf(call).since_id).toBeUndefined();
    });

    discardExternalFeedSessionForTests();
    const denied = harness({ key: 'home', items: ['100', '80'], permitted: false });
    const deniedApi = mockApi(() => ({ status: 200, data: [] }));

    denied.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await settle();
    expect(historyCalls(deniedApi.get, '/api/v1/timelines/home')).toEqual([]);
    expect(deniedApi.post.mock.calls.length).toBeGreaterThan(0);

    discardExternalFeedSessionForTests();
    const list = harness({ key: 'list:4', items: ['100', '80'], permitted: false });
    const listApi = mockApi(() => ({ status: 200, data: [] }));

    list.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    const listCalls = historyCalls(listApi.get, '/api/v1/timelines/list/4');

    expect(listCalls.length).toBeGreaterThan(0);
    listCalls.forEach(call => {
      expect(paramsOf(call).compact).toBe(true);
      expect(paramsOf(call).limit).toBe(40);
      expect(paramsOf(call).visibilities).toBeUndefined();
      expect(paramsOf(call).since_id).toBeUndefined();
    });
    expect(listCalls.some(call => paramsOf(call).max_id === '100')).toBe(true);

    discardExternalFeedSessionForTests();
    const seed = harness({ key: 'home', items: [], permitted: true, unread: 0 });
    const seedApi = mockApi((path, config) => {
      const maxId = config && config.params && config.params.max_id;

      if (path === '/api/v1/timelines/home' && !maxId) {
        return { status: 200, data: [status('40', { account: account('4') }), status('30', { account: account('3') })] };
      }

      return { status: 200, data: [] };
    });

    seed.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await settle();
    const seedCalls = historyCalls(seedApi.get, '/api/v1/timelines/home');
    const head = seedCalls.find(call => !paramsOf(call).max_id);

    expect(head).toBeTruthy();
    expect(paramsOf(head)).toEqual(expect.objectContaining({
      compact: true,
      limit: 40,
      visibilities: HOME_VISIBILITIES,
    }));
    expect(seed.read().getIn(['timelines', 'home', 'items']).toArray()).toEqual(['40', '30']);

    discardExternalFeedSessionForTests();
    const interior = harness({ key: 'list:4', items: ['100', '80'], permitted: false });
    const interiorApi = mockApi((path, config) => {
      const maxId = config && config.params && config.params.max_id;

      if (path === '/api/v1/timelines/list/4' && maxId === '100') {
        return { status: 200, data: [status('90', { account: account('9') })] };
      }

      return { status: 200, data: [] };
    });

    interior.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    expect(historyCalls(interiorApi.get, '/api/v1/timelines/list/4').map(call => paramsOf(call).max_id)).toEqual(['100']);
    expect(paramsOf(historyCalls(interiorApi.get, '/api/v1/timelines/list/4')[0]).compact).toBe(true);
    expect(interior.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '80']);

    discardExternalFeedSessionForTests();
    const exhausted = harness({ key: 'list:4', items: ['100', '80'], permitted: false, hasMore: false });
    const exhaustedApi = mockApi((path, config) => {
      const maxId = config && config.params && config.params.max_id;

      if (path === '/api/v1/timelines/list/4' && maxId === '80') {
        return { status: 200, data: [status('70', { account: account('7') })] };
      }

      return { status: 200, data: [] };
    });

    exhausted.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    const exhaustedCalls = historyCalls(exhaustedApi.get, '/api/v1/timelines/list/4');

    expect(exhaustedCalls.map(call => paramsOf(call).max_id)).toEqual(['80', '100']);
    exhaustedCalls.forEach(call => {
      expect(paramsOf(call).compact).toBe(true);
      expect(paramsOf(call).limit).toBe(40);
    });
    expect(exhausted.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '80', '70']);

    discardExternalFeedSessionForTests();
    const split = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      timelines: {
        'home:past': timelineRecord(['80', '40'], { unread: 1 }),
      },
    });

    split.replace(state => state.setIn(['timelines', 'home', 'splitTimelineId'], 'home:past'));
    const splitApi = mockApi((path, config) => {
      const maxId = config && config.params && config.params.max_id;

      if (maxId === '200') {
        return { status: 200, data: [status('150', { account: account('15') })] };
      }

      if (maxId === '80') {
        return { status: 200, data: [status('60', { account: account('6') })] };
      }

      return { status: 200, data: [] };
    });

    split.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await settle();
    const splitCalls = historyCalls(splitApi.get, '/api/v1/timelines/home');

    expect(splitCalls.map(call => paramsOf(call).max_id)).toEqual(['200', '80']);
    splitCalls.forEach(call => expect(paramsOf(call).compact).toBe(true));
    expect(split.read().getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '150', '100']);
    expect(split.read().getIn(['timelines', 'home:past', 'items']).toArray()).toEqual(['80', '60', '40']);
  });

  it('resolves compact references with the real importer and keeps array pages on the same timeline result', async () => {
    const compact = harness({ key: 'list:4', items: [], permitted: false, hasMore: true, unread: 4, pendingItems: ['101'], top: true });
    const compactApi = mockApi((path, config) => {
      if (path !== '/api/v1/timelines/list/4') {
        return { status: 200, data: [] };
      }

      if (config && config.params && config.params.max_id) {
        return { status: 200, data: [] };
      }

      return { status: 200, data: richCompactPage() };
    });

    compact.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    const compactState = compact.read();
    const compactItems = compactState.getIn(['timelines', 'list:4', 'items']).toArray();

    expect(compactItems).toEqual(['90', '80', '60', '55', '40', '12', '11']);
    expect(compactItems).not.toContain('70');
    expect(compactItems).not.toContain('99');
    expect(compactState.getIn(['timelines', 'list:4', 'pendingItems']).toArray()).toEqual(['101']);
    expect(compactState.getIn(['timelines', 'list:4', 'unread'])).toBe(4);
    expect(compactState.getIn(['timelines', 'list:4', 'top'])).toBe(true);
    expect(compactState.getIn(['statuses', '90', 'account'])).toBe('9');
    expect(compactState.getIn(['accounts', '9', 'acct'])).toBe('user9');
    expect(compactState.getIn(['statuses', '90', 'poll'])).toBe('p90');
    expect(compactState.getIn(['polls', 'p90', 'options', 0, 'title'])).toBe('Yes');
    expect(compactState.getIn(['statuses', '90', 'emojis', 0, 'shortcode'])).toBe('wave');
    expect(compactState.getIn(['statuses', '90', 'filtered', 0, 'filter'])).toBe('hide1');
    expect(compactState.getIn(['filters', 'hide1', 'filter_action'])).toBe('hide');
    expect(compactState.getIn(['statuses', '80', 'reblog'])).toBe('70');
    expect(compactState.getIn(['statuses', '70', 'content'])).toBe('<p>boost target</p>');
    expect(compactState.getIn(['statuses', '70', 'account'])).toBe('7');
    expect(compactState.getIn(['accounts', '7', 'username'])).toBe('user7');
    expect(compactState.getIn(['statuses', '80', 'filtered', 0, 'filter'])).toBe('warn1');
    expect(compactState.getIn(['filters', 'warn1', 'filter_action'])).toBe('warn');
    expect(compactState.getIn(['statuses', '60', 'quote_id'])).toBe('50');
    expect(compactState.getIn(['statuses', '50', 'content'])).toBe('<p>quote target</p>');
    expect(compactState.getIn(['statuses', '60', 'filtered', 0, 'filter'])).toBe('missing-filter');
    expect(compactState.getIn(['filters', 'missing-filter'])).toBeUndefined();
    expect(compactState.getIn(['statuses', '40', 'reblog'])).toBe('30');
    expect(compactState.getIn(['statuses', '40', 'quote_id'])).toBe('20');
    expect(compactState.getIn(['statuses', '30', 'quote_id'])).toBe('15');
    expect(compactState.getIn(['statuses', '30', 'content'])).toBe('<p>boost with quote</p>');
    expect(compactState.getIn(['statuses', '15', 'content'])).toBe('<p>quote of boost</p>');
    expect(compactState.getIn(['statuses', '20', 'account'])).toBe('2');
    expect(compactState.getIn(['statuses', '12', 'quote_id'])).toBe('11');
    expect(compactState.getIn(['statuses', '11', 'content'])).toBe('<p>primary target</p>');
    expect(compactState.get('statuses').has('99')).toBe(false);
    expect(compactState.get('statuses').has('54')).toBe(false);
    expect(compactState.get('accounts').has('99')).toBe(false);
    expect(compactState.getIn(['relationships', '9', 'following'])).toBe(true);
    expect(compactState.get('relationships').has('99')).toBe(false);
    expect(compactApi.get.mock.calls.some(call => String(call[0]).indexOf('/api/v1/statuses/54') === 0)).toBe(false);
    expect(importedStatusIds(compact.actions).sort()).toEqual(['11', '12', '15', '20', '30', '40', '50', '55', '60', '70', '80', '90']);

    discardExternalFeedSessionForTests();
    const arrayRun = harness({ key: 'list:4', items: [], permitted: false, unread: 4, pendingItems: ['101'], top: true });
    const arrayApi = mockApi((path, config) => {
      if (path !== '/api/v1/timelines/list/4') {
        return { status: 200, data: [] };
      }

      if (config && config.params && config.params.max_id) {
        return { status: 200, data: [] };
      }

      return { status: 200, data: richArrayPage() };
    });

    arrayRun.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    const arrayState = arrayRun.read();

    expect(arrayState.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(compactItems);
    expect(arrayState.getIn(['statuses', '80', 'reblog'])).toBe('70');
    expect(arrayState.getIn(['statuses', '40', 'reblog'])).toBe('30');
    expect(arrayState.getIn(['statuses', '30', 'quote_id'])).toBe('15');
    expect(arrayState.getIn(['statuses', '12', 'quote_id'])).toBe('11');
    expect(arrayState.getIn(['accounts', '7', 'acct'])).toBe('user7');
    expect(arrayState.get('statuses').keySeq().toSet()).toEqual(compactState.get('statuses').keySeq().toSet());
    expect(historyCalls(arrayApi.get, '/api/v1/timelines/list/4').length).toBe(historyCalls(compactApi.get, '/api/v1/timelines/list/4').length);
    expect(arrayApi.post.mock.calls.length).toBe(compactApi.post.mock.calls.length);
  });

  it('does not import a page that inserts nothing, including across a null gap', async () => {
    const stored = fromJS(status('90', { account: account('9'), content: '<p>NEW</p>' }));
    const run = harness({
      key: 'list:4',
      items: ['100', '90', '80'],
      permitted: false,
      statuses: { 90: stored },
      relationships: relationshipsReducer(undefined, {
        type: ACCOUNT_BLOCK_SUCCESS,
        relationship: { id: '9', blocking: true, following: true },
        statuses: ImmutableMap(),
      }),
    });
    const { get } = mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('90', '9', { content: '<p>OLD</p>' })],
        referenced_statuses: [compactStatus('70', '7', { content: '<p>skip</p>' })],
        accounts: [account('9'), account('7')],
        relationships: [relationship('9', { blocking: false, following: false })],
      },
    }));

    run.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();

    expect(run.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '80']);
    expect(run.read().getIn(['statuses', '90', 'content'])).toBe('<p>NEW</p>');
    expect(run.read().get('statuses').has('70')).toBe(false);
    expect(run.read().getIn(['relationships', '9', 'blocking'])).toBe(true);
    expect(run.read().getIn(['relationships', '9', 'following'])).toBe(true);
    expect(run.actions.some(action => action.type === STATUSES_IMPORT || action.type === ACCOUNTS_IMPORT || action.type === RELATIONSHIPS_FETCH_SUCCESS || action.type === FILTERS_IMPORT)).toBe(false);
    expect(historyCalls(get, '/api/v1/timelines/list/4').length).toBe(1);

    discardExternalFeedSessionForTests();
    const gap = harness({
      key: 'list:4',
      items: ['100', null, '40'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: ACCOUNT_BLOCK_SUCCESS,
        relationship: { id: '9', blocking: true },
        statuses: ImmutableMap(),
      }),
    });

    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('90', '9')],
        referenced_statuses: [compactStatus('70', '7')],
        accounts: [account('9')],
        relationships: [relationship('9', { blocking: false })],
      },
    }));
    gap.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    expect(gap.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', null, '40']);
    expect(gap.read().get('statuses').has('90')).toBe(false);
    expect(gap.read().get('accounts').has('9')).toBe(false);
    expect(gap.read().getIn(['relationships', '9', 'blocking'])).toBe(true);
  });

  const shownStatus = (state, id) => makeGetStatus()(state, { id, contextType: 'home' });

  // components/status.js mapStateToProps. The quoted row's own quote_muted
  // or its author's block, mute, blocked_by, or domain block masks the quote.
  const quoteMasked = (state, status) => {
    let row = status;

    if (row.get('reblog', null) !== null && typeof row.get('reblog') === 'object') {
      row = row.get('reblog');
    }

    if (row.get('quote', null) === null) {
      return !!row.get('quote_id', null);
    }

    const id = row.getIn(['quote', 'account', 'id'], null);

    return (id !== null && (state.getIn(['relationships', id, 'muting']) || state.getIn(['relationships', id, 'blocking']) || state.getIn(['relationships', id, 'blocked_by']) || state.getIn(['relationships', id, 'domain_blocking']))) || row.getIn(['quote', 'quote_muted']);
  };

  it('keeps a blocked or muted author out of placement without dropping the neighbour', async () => {
    const cases = [
      {
        name: 'block',
        apply: (dispatch) => dispatch({
          type: ACCOUNT_BLOCK_SUCCESS,
          relationship: { id: '9', blocking: true, muting: false, domain_blocking: false },
          statuses: ImmutableMap(),
        }),
        read: (state) => state.getIn(['relationships', '9', 'blocking']),
      },
      {
        name: 'mute',
        apply: (dispatch) => dispatch({
          type: ACCOUNT_MUTE_SUCCESS,
          relationship: { id: '9', blocking: false, muting: true, domain_blocking: false },
          statuses: ImmutableMap(),
        }),
        read: (state) => state.getIn(['relationships', '9', 'muting']),
      },
    ];

    for (let index = 0; index < cases.length; index += 1) {
      discardExternalFeedSessionForTests();
      const spec = cases[index];
      let release;
      const run = harness({ key: 'list:4', items: ['100', '80'], permitted: false });
      const get = jest.fn((path) => {
        if (path !== '/api/v1/timelines/list/4') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          release = () => resolve({
            status: 200,
            data: {
              statuses: [
                compactStatus('90', '9', { content: '<p>hidden</p>' }),
                compactStatus('85', '8', { content: '<p>neighbour</p>' }),
              ],
              accounts: [account('9'), account('8')],
              relationships: [
                relationship('9', { blocking: false, muting: false }),
                relationship('8', { following: true }),
              ],
            },
          });
        });
      });

      api.mockImplementation(() => ({
        get,
        post: (_path, body) => Promise.resolve({
          status: 200,
          data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
        }),
      }));
      run.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
      await drain();
      expect(release).toEqual(expect.any(Function));
      spec.apply(run.dispatch);
      release();
      await settle();
      const state = run.read();

      expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '80']);
      expect(state.get('statuses').has('90')).toBe(false);
      expect(shownStatus(state, '85')).not.toBeNull();
      expect(shownStatus(state, '85').get('content')).toBe('<p>neighbour</p>');
      expect(spec.read(state)).toBe(true);
      expect(historyCalls(get, '/api/v1/timelines/list/4').length).toBe(1);
    }
  });

  it('hides an id-referenced boost and a nested array boost, and still places the neighbour on a split and an exhausted tail', async () => {
    let release;
    const run = harness({ key: 'list:4', items: ['100', '80'], permitted: false });
    const get = jest.fn((path) => {
      if (path !== '/api/v1/timelines/list/4') {
        return Promise.resolve({ status: 200, data: [] });
      }

      return new Promise(resolve => {
        release = () => resolve({
          status: 200,
          data: {
            statuses: [
              compactStatus('90', '8', { content: '<p>boost</p>', reblog: '30' }),
              compactStatus('85', '4', { content: '<p>neighbour</p>', quote: '30', quote_id: '30' }),
            ],
            referenced_statuses: [compactStatus('30', '9', { content: '<p>original</p>' })],
            accounts: [account('8'), account('4'), account('9')],
            relationships: [relationship('9', { blocking: false })],
          },
        });
      });
    });

    api.mockImplementation(() => ({
      get,
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    run.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    run.dispatch({
      type: ACCOUNT_BLOCK_SUCCESS,
      relationship: { id: '9', blocking: true },
      statuses: ImmutableMap(),
    });
    release();
    await settle();
    let state = run.read();

    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '80']);
    expect(state.get('statuses').has('90')).toBe(false);
    expect(shownStatus(state, '85')).not.toBeNull();
    expect(state.getIn(['relationships', '9', 'blocking'])).toBe(true);

    discardExternalFeedSessionForTests();
    const nested = harness({ key: 'list:4', items: ['100', '80'], permitted: false });
    let nestedRelease;
    const nestedGet = jest.fn((path) => {
      if (path !== '/api/v1/timelines/list/4') {
        return Promise.resolve({ status: 200, data: [] });
      }

      return new Promise(resolve => {
        nestedRelease = () => resolve({
          status: 200,
          data: [
            status('90', {
              account: account('8'),
              content: '<p>boost</p>',
              reblog: status('30', { account: account('9'), content: '<p>original</p>' }),
            }),
            status('85', { account: account('4'), content: '<p>neighbour</p>' }),
          ],
        });
      });
    });

    api.mockImplementation(() => ({
      get: nestedGet,
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    nested.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    nested.dispatch({
      type: ACCOUNT_MUTE_SUCCESS,
      relationship: { id: '9', muting: true },
      statuses: ImmutableMap(),
    });
    nestedRelease();
    await settle();
    state = nested.read();
    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '80']);
    expect(state.get('statuses').has('90')).toBe(false);
    expect(shownStatus(state, '85').get('content')).toBe('<p>neighbour</p>');

    discardExternalFeedSessionForTests();
    const split = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      timelines: { 'home:past': timelineRecord(['80', '40']) },
    });

    split.replace(current => current.setIn(['timelines', 'home', 'splitTimelineId'], 'home:past'));
    let releaseLive;
    const splitGet = jest.fn((path, config) => {
      const maxId = config && config.params && config.params.max_id;

      if (path === '/api/v1/timelines/home' && maxId === '200') {
        return new Promise(resolve => {
          releaseLive = () => resolve({
            status: 200,
            data: {
              statuses: [
                compactStatus('150', '9', { content: '<p>hidden</p>' }),
                compactStatus('140', '4', { content: '<p>live</p>' }),
              ],
              accounts: [account('9'), account('4')],
              relationships: [relationship('9', { blocking: false })],
            },
          });
        });
      }

      if (path === '/api/v1/timelines/home' && maxId === '80') {
        return Promise.resolve({
          status: 200,
          data: {
            statuses: [compactStatus('60', '4', { content: '<p>history</p>' })],
            accounts: [account('4')],
          },
        });
      }

      return Promise.resolve({ status: 200, data: [] });
    });

    api.mockImplementation(() => ({
      get: splitGet,
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    split.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    split.dispatch({
      type: ACCOUNT_BLOCK_SUCCESS,
      relationship: { id: '9', blocking: true },
      statuses: ImmutableMap(),
    });
    releaseLive();
    await settle();
    state = split.read();
    expect(state.getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '140', '100']);
    expect(state.getIn(['timelines', 'home:past', 'items']).toArray()).toEqual(['80', '60', '40']);
    expect(state.get('statuses').has('150')).toBe(false);
    expect(shownStatus(state, '140').get('content')).toBe('<p>live</p>');
    expect(shownStatus(state, '60').get('content')).toBe('<p>history</p>');

    discardExternalFeedSessionForTests();
    const exhausted = harness({ key: 'list:4', items: ['100', '80'], permitted: false, hasMore: false });
    let releaseTail;

    api.mockImplementation(() => ({
      get: (path, config) => {
        const maxId = config && config.params && config.params.max_id;

        if (path === '/api/v1/timelines/list/4' && maxId === '80') {
          return new Promise(resolve => {
            releaseTail = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('70', '7', { content: '<p>muted tail</p>' }),
                  compactStatus('65', '6', { content: '<p>tail</p>' }),
                ],
                accounts: [account('7'), account('6')],
                relationships: [relationship('7', { muting: false })],
              },
            });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    exhausted.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    exhausted.dispatch({
      type: ACCOUNT_MUTE_SUCCESS,
      relationship: { id: '7', muting: true },
      statuses: ImmutableMap(),
    });
    releaseTail();
    await settle();
    state = exhausted.read();
    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '80', '65']);
    expect(state.get('statuses').has('70')).toBe(false);
    expect(shownStatus(state, '65').get('content')).toBe('<p>tail</p>');
    expect(state.getIn(['relationships', '7', 'muting'])).toBe(true);
  });

  it('keeps domain_blocking on a known account and does not invent it for an account the action did not name', async () => {
    let release;
    const run = harness({ key: 'list:4', items: ['100', '80'], permitted: false });
    const get = jest.fn((path) => {
      if (path !== '/api/v1/timelines/list/4') {
        return Promise.resolve({ status: 200, data: [] });
      }

      return new Promise(resolve => {
        release = () => resolve({
          status: 200,
          data: {
            statuses: [
              compactStatus('90', '9', { content: '<p>known</p>' }),
              compactStatus('85', '8', { content: '<p>unnamed</p>' }),
            ],
            accounts: [account('9'), account('8')],
            relationships: [
              relationship('9', { domain_blocking: false }),
              relationship('8', { domain_blocking: false }),
            ],
          },
        });
      });
    });

    api.mockImplementation(() => ({
      get,
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    run.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    run.dispatch({ type: DOMAIN_BLOCK_SUCCESS, accounts: ['9'] });
    release();
    await settle();
    const state = run.read();

    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '85', '80']);
    expect(shownStatus(state, '90')).not.toBeNull();
    expect(shownStatus(state, '85')).not.toBeNull();
    expect(state.getIn(['relationships', '9', 'domain_blocking'])).toBe(true);
    expect(state.getIn(['relationships', '8', 'domain_blocking'])).toBe(false);
  });

  it('applies a warm reblog filter without replacing the stored body', async () => {
    const preload = (box) => {
      box.dispatch(importFetchedStatuses([
        status('30', {
          account: account('3'),
          content: '<p>NEW</p>',
          filtered: [],
          updated_at: '2020-02-02T00:00:00.000Z',
          poll,
          quote_muted: false,
        }),
        status('81', {
          account: account('11'),
          content: '<p>KEPT</p>',
          filtered: [],
          updated_at: '2020-02-02T00:00:00.000Z',
        }),
      ]));
      box.replace(current => current.setIn(['statuses', '30', 'translation'], fromJS({ content: 'translated' })));
    };
    const run = harness({ key: 'list:4', items: ['100', '81', '80'], permitted: false });

    preload(run);
    run.replace(current => current
      .setIn(['statuses', '30', 'translationRequestId'], 'req-30')
      .setIn(['statuses', '30', 'emoji_reactions'], fromJS([{ name: 'wave', count: 2 }])),
    );
    const before = run.read();
    const beforeHtml = before.getIn(['statuses', '30', 'contentHtml']);
    const beforePoll = before.getIn(['polls', 'p90']);
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [
          compactStatus('85', '8', { content: '<p>boost</p>', reblog: '30', filtered: [{ filter: hideFilter, keyword_matches: ['boost'] }] }),
          compactStatus('84', '4', { content: '<p>other boost</p>', reblog: '30' }),
          compactStatus('82', '12', { content: '<p>quotes primary</p>', quote: '81', quote_id: '81' }),
          compactStatus('81', '11', { content: '<p>KEPT</p>', filtered: [{ filter: warnFilter, keyword_matches: ['kept'] }] }),
        ],
        referenced_statuses: [
          compactStatus('30', '3', {
            content: '<p>NEW</p>',
            spoiler_text: '',
            updated_at: '2020-03-03T00:00:00.000Z',
            poll,
            filtered: [{ filter: hideFilter, keyword_matches: ['new'] }, { filter: 'missing-filter' }],
            quote_muted: true,
          }),
        ],
        accounts: [account('8'), account('4'), account('12'), account('11'), account('3')],
        relationships: [relationship('3', { following: true })],
      },
    }));
    run.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    let state = run.read();

    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '84', '82', '81', '80']);
    expect(state.getIn(['statuses', '30', 'content'])).toBe('<p>NEW</p>');
    expect(state.getIn(['statuses', '30', 'contentHtml'])).toBe(beforeHtml);
    expect(state.getIn(['statuses', '30', 'translation', 'content'])).toBe('translated');
    expect(state.getIn(['statuses', '30', 'translationRequestId'])).toBe('req-30');
    expect(state.getIn(['statuses', '30', 'emoji_reactions', 0, 'count'])).toBe(2);
    expect(state.getIn(['statuses', '30', 'poll'])).toBe('p90');
    expect(state.getIn(['polls', 'p90'])).toEqual(beforePoll);
    expect(state.getIn(['statuses', '30', 'quote_muted'])).toBe(true);
    expect(state.getIn(['statuses', '30', 'filtered', 0, 'filter'])).toBe('hide1');
    expect(state.getIn(['statuses', '30', 'filtered', 1, 'filter'])).toBe('missing-filter');
    expect(state.getIn(['filters', 'missing-filter'])).toBeUndefined();
    expect(state.getIn(['statuses', '81', 'content'])).toBe('<p>KEPT</p>');
    expect(state.getIn(['statuses', '81', 'filtered', 0, 'filter'])).toBe('warn1');
    expect(state.getIn(['relationships', '3', 'following'])).toBe(true);
    expect(shownStatus(state, '85')).toBeNull();
    expect(shownStatus(state, '84')).toBeNull();
    expect(shownStatus(state, '81')).not.toBeNull();
    expect(shownStatus(state, '81').get('matched_filters')).toEqual(ImmutableList(['Careful']));
    expect(shownStatus(state, '82')).not.toBeNull();

    discardExternalFeedSessionForTests();
    const cleared = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

    cleared.dispatch(importFetchedStatuses([
      status('30', {
        account: account('3'),
        content: '<p>NEW</p>',
        updated_at: '2020-02-02T00:00:00.000Z',
        filtered: [{ filter: hideFilter, keyword_matches: ['new'] }],
      }),
    ]));
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('85', '8', { content: '<p>boost</p>', reblog: '30' })],
        referenced_statuses: [compactStatus('30', '3', { content: '<p>NEW</p>', filtered: [] })],
        accounts: [account('8'), account('3')],
      },
    }));
    cleared.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    state = cleared.read();
    expect(state.getIn(['statuses', '30', 'content'])).toBe('<p>NEW</p>');
    expect(state.getIn(['statuses', '30', 'filtered'])).toEqual(ImmutableList());
    expect(shownStatus(state, '85')).not.toBeNull();

    discardExternalFeedSessionForTests();
    const different = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

    different.dispatch(importFetchedStatuses([
      status('30', {
        account: account('3'),
        content: '<p>NEW</p>',
        updated_at: '2020-02-02T00:00:00.000Z',
        filtered: [{ filter: hideFilter, keyword_matches: ['new'] }],
        quote_muted: true,
      }),
    ]));
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('85', '8', { content: '<p>boost</p>', reblog: '30' })],
        referenced_statuses: [compactStatus('30', '3', { content: '<p>OLD</p>', filtered: [], quote_muted: false })],
        accounts: [account('8'), account('3')],
      },
    }));
    different.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    state = different.read();
    expect(state.getIn(['statuses', '30', 'content'])).toBe('<p>NEW</p>');
    expect(state.getIn(['statuses', '30', 'quote_muted'])).toBe(true);
    expect(state.getIn(['statuses', '30', 'filtered', 0, 'filter'])).toBe('hide1');
    expect(shownStatus(state, '85')).toBeNull();

    discardExternalFeedSessionForTests();
    let release;
    const rules = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

    rules.dispatch(importFetchedStatuses([
      status('30', {
        account: account('3'),
        content: '<p>NEW</p>',
        filtered: [{ filter: hideFilter, keyword_matches: ['new'] }],
      }),
    ]));
    const rulesGet = jest.fn((path) => {
      if (path !== '/api/v1/timelines/list/4') {
        return Promise.resolve({ status: 200, data: [] });
      }

      return new Promise(resolve => {
        release = () => resolve({
          status: 200,
          data: {
            statuses: [compactStatus('85', '8', { content: '<p>boost</p>', reblog: '30' })],
            referenced_statuses: [compactStatus('30', '3', { content: '<p>NEW</p>', filtered: [] })],
            accounts: [account('8'), account('3')],
          },
        });
      });
    });

    api.mockImplementation(() => ({
      get: rulesGet,
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    rules.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    rules.replace(current => current.set('filterMatches', fromJS({
      generation: 4,
      entries: { 30: { resultGeneration: 4, filterIds: ['hide1'] } },
    })));
    release();
    await settle();
    state = rules.read();
    expect(state.getIn(['statuses', '30', 'filtered', 0, 'filter'])).toBe('hide1');
    expect(shownStatus(state, '85')).toBeNull();
  });

  const hideDefinition = {
    id: '9',
    title: 'Spam',
    context: ['home'],
    filter_action: 'hide',
    keywords: [{ keyword: 'new', whole_word: false }],
    statuses: [],
    tags: [],
  };

  const publishFilters = (box, filters) => {
    box.dispatch({
      type: FILTERS_FETCH_SUCCESS,
      filters,
      receivedAt: Date.now(),
    });

    return box.read().getIn(['filterMatches', 'generation'], 0);
  };

  const finishMatch = (box, generation, requestId, matches) => {
    const ids = Object.keys(matches);

    box.dispatch({ type: FILTER_MATCHES_REQUEST, generation, requestId, ids });
    box.dispatch({
      type: FILTER_MATCHES_SUCCESS,
      generation,
      requestId,
      ids,
      matches,
      unavailable: [],
    });
  };

  it('reads a reblog overlay at display time and does not copy it onto filtered', async () => {
    const select = makeGetStatus();
    const view = (state, id) => select(state, { id, contextType: 'home' });
    const warnResult = { filter: warnFilter, keyword_matches: ['new'] };
    const run = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

    run.dispatch(importFetchedStatuses([
      status('30', {
        account: account('3'),
        content: '<p>NEW</p>',
        filtered: [warnResult],
        poll,
      }),
      status('86', { account: account('4'), content: '<p>neighbour</p>' }),
    ]));
    const generation = publishFilters(run, [hideDefinition, warnFilter]);

    finishMatch(run, generation, 1, { 30: ['9'] });
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [
          compactStatus('85', '8', {
            content: '<p>boost</p>',
            reblog: '30',
            filtered: [warnResult],
          }),
          compactStatus('84', '4', { content: '<p>neighbour</p>' }),
        ],
        referenced_statuses: [
          compactStatus('30', '3', {
            content: '<p>NEW</p>',
            poll,
            filtered: [warnResult],
          }),
        ],
        accounts: [account('8'), account('4'), account('3')],
      },
    }));
    run.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    let state = run.read();
    const requests = api.mock.calls.length;

    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '84', '80']);
    expect(state.getIn(['statuses', '30', 'filtered', 0, 'filter'])).toBe('warn1');
    expect(state.getIn(['statuses', '30', 'filtered']).some(result => result.get('filter') === '9')).toBe(false);
    expect(state.getIn(['statuses', '30', 'content'])).toBe('<p>NEW</p>');
    expect(view(state, '85')).toBeNull();
    expect(view(state, '30')).toBeNull();
    expect(view(state, '84')).not.toBeNull();
    expect(state.getIn(['filterMatches', 'entries', '85'])).toBeUndefined();

    finishMatch(run, generation, 2, { 30: [] });
    state = run.read();
    expect(api.mock.calls.length).toBe(requests);
    expect(view(state, '85')).not.toBeNull();
    expect(view(state, '85').get('matched_filters')).toEqual(false);
    expect(state.getIn(['statuses', '30', 'filtered', 0, 'filter'])).toBe('warn1');
    expect(view(state, '85')).toBe(view(state, '85'));

    finishMatch(run, generation, 3, { 30: ['warn1'] });
    state = run.read();
    expect(api.mock.calls.length).toBe(requests);
    expect(view(state, '85').get('matched_filters')).toEqual(ImmutableList(['Careful']));
    expect(state.getIn(['statuses', '30', 'filtered']).some(result => result.get('filter') === '9')).toBe(false);

    finishMatch(run, generation, 4, { 30: ['9'] });
    expect(view(run.read(), '85')).toBeNull();
    run.dispatch({
      type: POLLS_IMPORT,
      polls: [{ ...poll, options: [{ title: 'Changed', votes_count: 1 }, { title: 'No', votes_count: 0 }] }],
    });
    state = run.read();
    expect(api.mock.calls.length).toBe(requests);
    expect(state.getIn(['filterMatches', 'entries', '30', 'filterIds'])).toBeUndefined();
    expect(state.getIn(['statuses', '30', 'filtered', 0, 'filter'])).toBe('warn1');
    expect(view(state, '85')).not.toBeNull();
    expect(view(state, '85').get('matched_filters')).toEqual(ImmutableList(['Careful']));
  });

  it('keeps wrapper overlay, status-id rules, and stale reblog overlays apart', () => {
    const select = makeGetStatus();
    const view = (state, id) => select(state, { id, contextType: 'home' });
    const warnResult = { filter: warnFilter, keyword_matches: ['new'] };
    const wrapped = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

    wrapped.dispatch(importFetchedStatuses([
      status('30', { account: account('3'), content: '<p>NEW</p>', filtered: [warnResult], poll }),
      status('85', { account: account('8'), content: '<p>boost</p>', reblog: '30', filtered: [warnResult] }),
    ]));
    const generation = publishFilters(wrapped, [hideDefinition, warnFilter]);

    finishMatch(wrapped, generation, 2, { 30: ['9'], 85: [] });
    let state = wrapped.read();

    expect(view(state, '85')).not.toBeNull();
    expect(view(state, '85').get('matched_filters')).toEqual(false);
    expect(view(state, '30')).toBeNull();
    expect(state.getIn(['statuses', '30', 'filtered', 0, 'filter'])).toBe('warn1');

    finishMatch(wrapped, generation, 3, { 30: [], 85: ['9'] });
    state = wrapped.read();
    expect(view(state, '85')).toBeNull();
    expect(view(state, '30')).not.toBeNull();
    expect(view(state, '30').get('matched_filters')).toEqual(false);

    const ruled = harness({ key: 'list:4', items: [], permitted: false });

    ruled.dispatch(importFetchedStatuses([
      status('30', { account: account('3'), content: '<p>NEW</p>', filtered: [warnResult], poll }),
      status('85', {
        account: account('8'),
        content: '<p>boost</p>',
        reblog: '30',
        filtered: [{ filter: hideDefinition, status_matches: ['85'] }],
      }),
    ]));
    const ruledGeneration = publishFilters(ruled, [{
      ...hideDefinition,
      statuses: [{ id: 'fs85', status_id: '85' }],
    }, warnFilter]);

    finishMatch(ruled, ruledGeneration, 1, { 30: [] });
    state = ruled.read();
    expect(state.getIn(['filterMatches', 'entries', '85'])).toBeUndefined();
    expect(view(state, '85')).toBeNull();
    expect(state.getIn(['statuses', '85', 'filtered', 0, 'filter'])).toBe('9');
    expect(state.getIn(['statuses', '30', 'filtered', 0, 'filter'])).toBe('warn1');

    const stale = harness({ key: 'list:4', items: [], permitted: false });

    stale.dispatch(importFetchedStatuses([
      status('30', { account: account('3'), content: '<p>NEW</p>', filtered: [warnResult], poll }),
      status('85', { account: account('8'), content: '<p>boost</p>', reblog: '30', filtered: [] }),
    ]));
    publishFilters(stale, [hideDefinition]);
    const firstGeneration = stale.read().getIn(['filterMatches', 'generation'], 0);

    finishMatch(stale, firstGeneration, 1, { 30: ['9'] });
    stale.dispatch({
      type: FILTERS_FETCH_SUCCESS,
      filters: [
        { ...hideDefinition, keywords: [{ keyword: 'other', whole_word: false }] },
        warnFilter,
      ],
      receivedAt: Date.now(),
    });
    state = stale.read();
    expect(state.getIn(['filterMatches', 'generation'])).toBe(firstGeneration + 1);
    expect(view(state, '85')).not.toBeNull();
    expect(view(state, '85').get('matched_filters')).toEqual(ImmutableList(['Careful']));
    expect(state.getIn(['statuses', '30', 'filtered']).some(result => result.get('filter') === '9')).toBe(false);

    stale.dispatch({ type: FILTER_MATCHES_CLEAR, ids: ['30'] });
    state = stale.read();
    expect(state.getIn(['filterMatches', 'entries', '30'])).toBeUndefined();
    expect(view(state, '85').get('matched_filters')).toEqual(ImmutableList(['Careful']));
  });

  it('keeps a status-id rule only when it names this boost and the definition still lists it', () => {
    const select = makeGetStatus();
    const view = (state, id) => select(state, { id, contextType: 'home' });
    const open = (filtered, filters, matches = { 30: [] }) => {
      const box = harness({ key: 'list:4', items: [], permitted: false });

      box.dispatch(importFetchedStatuses([
        status('30', { account: account('3'), content: '<p>NEW</p>', filtered: [], poll }),
        status('85', { account: account('8'), content: '<p>boost</p>', reblog: '30', filtered }),
      ]));
      const generation = publishFilters(box, filters);

      finishMatch(box, generation, 1, matches);

      return box.read();
    };
    const wrapperRule = {
      ...hideDefinition,
      statuses: [{ id: 'fs85', status_id: '85' }],
    };
    const hidden = open(
      [{ filter: '9', status_matches: ['85'] }],
      [wrapperRule, warnFilter],
    );

    expect(view(hidden, '85')).toBeNull();

    const originalOnly = open(
      [{ filter: '9', status_matches: ['30'] }],
      [wrapperRule, warnFilter],
    );

    expect(view(originalOnly, '85')).not.toBeNull();
    expect(view(originalOnly, '85').get('matched_filters')).toEqual(false);

    const removedRule = {
      ...hideDefinition,
      statuses: [{ id: 'fs99', status_id: '99' }],
    };
    const dropped = open(
      [{ filter: '9', status_matches: ['85'] }],
      [removedRule, warnFilter],
    );

    expect(dropped.getIn(['filters', '9', 'keywords']).size).toBe(1);
    expect(view(dropped, '85')).not.toBeNull();
    expect(dropped.getIn(['statuses', '85', 'filtered', 0, 'status_matches']).toArray()).toEqual(['85']);

    const both = open(
      [{ filter: '9', status_matches: ['30', '85'] }],
      [wrapperRule, warnFilter],
    );

    expect(view(both, '85')).toBeNull();

    const compatible = { ...hideDefinition };

    delete compatible.statuses;
    const legacy = open(
      [{ filter: '9', status_matches: ['85'] }],
      [compatible, warnFilter],
    );

    expect(legacy.getIn(['filters', '9']).has('statuses')).toBe(false);
    expect(view(legacy, '85')).toBeNull();

    const warnRule = {
      ...warnFilter,
      keywords: [{ keyword: 'boost', whole_word: false }],
      statuses: [{ id: 'fs-warn', status_id: '85' }],
    };
    const duplicate = open(
      [{ filter: warnRule, status_matches: ['85'] }],
      [warnRule],
      { 30: ['warn1'] },
    );

    expect(view(duplicate, '85')).not.toBeNull();
    expect(view(duplicate, '85').get('matched_filters').toArray()).toEqual(['Careful']);
  });

  it('does not clear a hide when only the filter target changes, and does clear a matching target', async () => {
    const base = {
      account: account('3'),
      content: '<p>NEW</p>',
      spoiler_text: '',
      filtered: [{ filter: hideFilter, keyword_matches: ['new'] }],
      tags: [{ name: 'Spam' }],
      poll,
      status_reference_ids: ['12'],
      edited_at: '2020-02-02T00:00:00.000Z',
      url: 'https://example.test/30',
    };
    const openPage = async (pageBody) => {
      discardExternalFeedSessionForTests();
      const box = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

      box.dispatch(importFetchedStatuses([status('30', base)]));
      mockApi(() => ({
        status: 200,
        data: {
          statuses: [compactStatus('85', '8', { content: '<p>boost</p>', reblog: '30' })],
          referenced_statuses: [compactStatus('30', '3', pageBody)],
          accounts: [account('8'), account('3')],
        },
      }));
      box.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
      await settle();

      return box.read();
    };
    const same = {
      content: '<p>NEW</p>',
      spoiler_text: '',
      tags: [{ name: 'spam' }],
      poll,
      status_reference_ids: ['12'],
      edited_at: '2020-02-02T00:00:00.000Z',
      url: 'https://example.test/30',
      updated_at: '2020-04-04T00:00:00.000Z',
      filtered: [],
    };

    expect((await openPage({ ...same, tags: [] })).getIn(['statuses', '30', 'filtered', 0, 'filter'])).toBe('hide1');
    expect((await openPage({ ...same, poll: { ...poll, options: [{ title: 'Nope' }, { title: 'No' }] } })).getIn(['statuses', '30', 'filtered', 0, 'filter'])).toBe('hide1');
    expect((await openPage({ ...same, status_reference_ids: ['13'] })).getIn(['statuses', '30', 'filtered', 0, 'filter'])).toBe('hide1');
    expect((await openPage({ ...same, poll: null })).getIn(['statuses', '30', 'filtered', 0, 'filter'])).toBe('hide1');

    const cleared = await openPage(same);

    expect(cleared.getIn(['statuses', '30', 'filtered'])).toEqual(ImmutableList());
    expect(cleared.getIn(['statuses', '30', 'content'])).toBe('<p>NEW</p>');
    expect(shownStatus(cleared, '85')).not.toBeNull();

    const warned = await openPage({ ...same, filtered: [{ filter: warnFilter, keyword_matches: ['new'] }] });

    expect(warned.getIn(['statuses', '30', 'filtered', 0, 'filter'])).toBe('warn1');
    expect(shownStatus(warned, '85')).not.toBeNull();
    expect(shownStatus(warned, '85').get('matched_filters')).toEqual(ImmutableList(['Careful']));
  });

  it('does not lift quote_muted for this row author, and does for a nested quote author', async () => {
    const blocked = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

    blocked.dispatch(importFetchedStatuses([
      status('30', {
        account: account('3'),
        content: '<p>NEW</p>',
        quote_muted: true,
        poll,
        filtered: [{ filter: hideFilter, keyword_matches: ['new'] }],
      }),
    ]));
    blocked.dispatch({
      type: ACCOUNT_BLOCK_SUCCESS,
      relationship: { id: '3', blocking: true },
      statuses: ImmutableMap(),
    });
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('85', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' })],
        referenced_statuses: [compactStatus('30', '3', {
          content: '<p>NEW</p>',
          poll,
          quote_muted: false,
          filtered: [],
        })],
        accounts: [account('8'), account('3')],
      },
    }));
    blocked.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    const blockedState = blocked.read();
    const parent = shownStatus(blockedState, '85');

    expect(blockedState.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '80']);
    expect(blockedState.getIn(['statuses', '30', 'filtered'])).toEqual(ImmutableList());
    expect(blockedState.getIn(['statuses', '30', 'quote_muted'])).toBe(true);
    expect(parent).not.toBeNull();
    expect(parent.getIn(['quote', 'quote_muted'])).toBe(true);
    expect(quoteMasked(blockedState, parent)).toBe(true);

    discardExternalFeedSessionForTests();
    const nested = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

    nested.dispatch(importFetchedStatuses([
      status('15', { account: account('9'), content: '<p>grandchild</p>' }),
      status('30', {
        account: account('3'),
        content: '<p>NEW</p>',
        quote_muted: true,
        quote_id: '15',
        poll,
      }),
    ]));
    nested.dispatch({
      type: ACCOUNT_BLOCK_SUCCESS,
      relationship: { id: '9', blocking: true },
      statuses: ImmutableMap(),
    });
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('85', '8', { content: '<p>boost</p>', reblog: '30' })],
        referenced_statuses: [compactStatus('30', '3', {
          content: '<p>NEW</p>',
          poll,
          quote_muted: false,
          quote_id: '15',
        })],
        accounts: [account('8'), account('3')],
      },
    }));
    nested.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    expect(nested.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '80']);
    expect(nested.read().getIn(['statuses', '30', 'quote_muted'])).toBe(false);
    expect(nested.read().getIn(['relationships', '9', 'blocking'])).toBe(true);
  });

  it('revalidates an unknown filter object after baseline without replacing a known definition', async () => {
    const run = harness({ key: 'list:4', items: ['100', '80'], permitted: false });
    const known = {
      id: '7',
      title: 'Canonical',
      context: ['home'],
      filter_action: 'warn',
      keywords: [{ keyword: 'kept', whole_word: true }],
      statuses: [],
      tags: [],
    };
    const canonical = {
      id: '42',
      title: 'From server',
      context: ['home'],
      filter_action: 'hide',
      keywords: [{ keyword: 'new', whole_word: false }],
      statuses: [],
      tags: [],
    };

    run.dispatch({ type: FILTERS_FETCH_SUCCESS, filters: [known], receivedAt: Date.now() });
    run.dispatch(importFetchedStatuses([
      status('30', { account: account('3'), content: '<p>NEW</p>', filtered: [] }),
    ]));
    const get = jest.fn((path) => {
      if (path === '/api/v2/filters') {
        return Promise.resolve({ status: 200, data: [known, canonical] });
      }

      if (path === '/api/v1/timelines/list/4') {
        return Promise.resolve({
          status: 200,
          data: {
            statuses: [compactStatus('85', '8', { content: '<p>boost</p>', reblog: '30' })],
            referenced_statuses: [compactStatus('30', '3', {
              content: '<p>NEW</p>',
              filtered: [{
                filter: { id: 42, title: 'Stale', filter_action: 'hide', context: ['home'] },
                keyword_matches: ['new'],
              }, {
                filter: { id: '7', title: 'Old title', filter_action: 'hide', context: ['home'] },
                keyword_matches: ['kept'],
              }],
            })],
            accounts: [account('8'), account('3')],
          },
        });
      }

      return Promise.resolve({ status: 200, data: [] });
    });

    api.mockImplementation(() => ({
      get,
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: ((body && body.ids) || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    run.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    expect(run.read().getIn(['filters', '7', 'title'])).toBe('Canonical');
    expect(run.read().getIn(['statuses', '85', 'filtered'])).toBeUndefined();
    await settle();
    expect(run.read().getIn(['filters', '7', 'title'])).toBe('Canonical');
    expect(run.read().getIn(['filters', '42', 'title'])).toBe('From server');
    expect(run.read().getIn(['filters', '42', 'keywords']).size).toBe(1);
    expect(get.mock.calls.some(call => call[0] === '/api/v2/filters')).toBe(true);
  });

  const wireRelationship = (id, extra = {}) => ({
    id: String(id),
    following: false,
    delivery_following: false,
    showing_reblogs: true,
    notifying: false,
    followed_by: false,
    blocking: false,
    blocked_by: false,
    muting: false,
    muting_notifications: false,
    requested: false,
    domain_blocking: false,
    endorsed: false,
    note: '',
    account_subscribing: {},
    ...extra,
  });

  it('keeps follow and subscription changes that land while relationships are in flight', async () => {
    const initial = relationshipsReducer(undefined, {
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [
        wireRelationship('9', { following: true, account_subscribing: { 5: { reblogs: true } } }),
        wireRelationship('4', { following: true, account_subscribing: {} }),
      ],
    });
    let release;
    const run = harness({ key: 'list:4', items: ['100', '80'], permitted: false, relationships: initial });
    const get = jest.fn((path) => {
      if (path !== '/api/v1/timelines/list/4') {
        return Promise.resolve({ status: 200, data: [] });
      }

      return new Promise(resolve => {
        release = () => resolve({
          status: 200,
          data: {
            statuses: [
              compactStatus('90', '9', { content: '<p>author</p>' }),
              compactStatus('85', '8', { content: '<p>cold</p>' }),
            ],
            accounts: [account('9'), account('8')],
            relationships: [
              wireRelationship('9', {
                following: true,
                account_subscribing: { 5: { reblogs: true }, 6: { reblogs: false } },
              }),
              wireRelationship('8', { following: true, account_subscribing: { 7: { reblogs: true } } }),
            ],
          },
        });
      });
    });

    api.mockImplementation(() => ({
      get,
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    run.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    run.dispatch({
      type: ACCOUNT_UNFOLLOW_SUCCESS,
      relationship: wireRelationship('9', { following: false, account_subscribing: { 5: { reblogs: true } } }),
      statuses: ImmutableMap(),
    });
    run.dispatch({ type: ACCOUNT_UNSUBSCRIBE_REQUEST, id: '9' });
    run.dispatch({
      type: ACCOUNT_UNFOLLOW_SUCCESS,
      relationship: wireRelationship('4', { following: false, account_subscribing: {} }),
      statuses: ImmutableMap(),
    });
    release();
    await settle();
    const state = run.read();

    expect(state.getIn(['relationships', '9', 'following'])).toBe(false);
    expect(state.getIn(['relationships', '9', 'subscribing'])).toBe(false);
    expect(state.getIn(['relationships', '4', 'following'])).toBe(false);
    expect(state.getIn(['relationships', '8', 'following'])).toBe(true);
    expect(state.getIn(['relationships', '8', 'subscribing', '7', 'reblogs'])).toBe(true);
    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '85', '80']);

    discardExternalFeedSessionForTests();
    const quiet = harness({
      key: 'list:4',
      items: ['100', '80'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { following: true, account_subscribing: { 5: { reblogs: true } } })],
      }),
    });
    let quietRelease;

    api.mockImplementation(() => ({
      get: (path) => {
        if (path !== '/api/v1/timelines/list/4') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          quietRelease = () => resolve({
            status: 200,
            data: {
              statuses: [compactStatus('90', '9', { content: '<p>author</p>' })],
              accounts: [account('9')],
              relationships: [wireRelationship('9', {
                following: true,
                account_subscribing: { 5: { reblogs: true }, 6: { reblogs: false } },
              })],
            },
          });
        });
      },
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    quiet.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    quietRelease();
    await settle();
    expect(quiet.read().getIn(['relationships', '9', 'following'])).toBe(true);
    expect(quiet.read().getIn(['relationships', '9', 'subscribing', '6', 'reblogs'])).toBe(false);
    expect(quiet.read().getIn(['relationships', '9', 'subscribing', '5', 'reblogs'])).toBe(true);

    discardExternalFeedSessionForTests();
    const optimistic = harness({
      key: 'list:4',
      items: ['100', '80'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { following: true, account_subscribing: {} })],
      }),
    });
    let optimisticRelease;

    api.mockImplementation(() => ({
      get: (path) => {
        if (path !== '/api/v1/timelines/list/4') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          optimisticRelease = () => resolve({
            status: 200,
            data: {
              statuses: [compactStatus('90', '9', { content: '<p>author</p>' })],
              accounts: [account('9')],
              relationships: [wireRelationship('9', { following: true, account_subscribing: {} })],
            },
          });
        });
      },
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    optimistic.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    optimistic.dispatch({ type: ACCOUNT_SUBSCRIBE_REQUEST, id: '9', locked: false });
    optimisticRelease();
    await settle();
    expect(optimistic.read().getIn(['relationships', '9', 'subscribing'])).toBe(true);
    expect(optimistic.read().getIn(['relationships', '9', 'following'])).toBe(true);
  });

  const deferHistory = (data) => {
    let release = () => {};
    const get = jest.fn((path) => {
      if (path !== '/api/v1/timelines/list/4') {
        return Promise.resolve({ status: 200, data: [] });
      }

      return new Promise(resolve => {
        release = () => resolve({ status: 200, data });
      });
    });

    api.mockImplementation(() => ({
      get,
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));

    return { get, release: () => release() };
  };

  it('keeps pending and round-trip relationship actions ahead of a late page', async () => {
    const subscribed = relationshipsReducer(undefined, {
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('9', { following: true, account_subscribing: { 5: { reblogs: true } } })],
    });
    const pending = harness({ key: 'list:4', items: ['100', '80'], permitted: false, relationships: subscribed });

    pending.dispatch({ type: ACCOUNT_UNSUBSCRIBE_REQUEST, id: '9' });
    const pendingPage = deferHistory({
      statuses: [compactStatus('90', '9', { content: '<p>author</p>' })],
      accounts: [account('9')],
      relationships: [wireRelationship('9', { following: true, account_subscribing: { 5: { reblogs: true } } })],
    });

    pending.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    pendingPage.release();
    await settle();
    expect(pending.read().getIn(['relationships', '9', 'subscribing'])).toBe(false);
    expect(pending.read().getIn(['relationships', '9', 'following'])).toBe(true);

    discardExternalFeedSessionForTests();
    const aba = harness({
      key: 'list:4',
      items: ['100', '80'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { following: false })],
      }),
    });
    const abaPage = deferHistory({
      statuses: [compactStatus('90', '9', { content: '<p>author</p>' }), compactStatus('84', '4', { content: '<p>other</p>' })],
      accounts: [account('9'), account('4')],
      relationships: [
        wireRelationship('9', { following: true }),
        wireRelationship('4', { following: true, account_subscribing: { 7: { reblogs: true } } }),
      ],
    });

    aba.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    aba.dispatch({
      type: ACCOUNT_FOLLOW_SUCCESS,
      relationship: wireRelationship('9', { following: true }),
    });
    aba.dispatch({
      type: ACCOUNT_UNFOLLOW_SUCCESS,
      relationship: wireRelationship('9', { following: false }),
      statuses: ImmutableMap(),
    });
    aba.dispatch({
      type: ACCOUNT_UNFOLLOW_SUCCESS,
      relationship: wireRelationship('4', { following: false }),
      statuses: ImmutableMap(),
    });
    abaPage.release();
    await settle();
    expect(aba.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '84', '80']);
    expect(aba.read().getIn(['relationships', '9', 'following'])).toBe(false);
    expect(aba.read().getIn(['relationships', '4', 'following'])).toBe(false);
    expect(aba.read().getIn(['relationships', '4', 'subscribing', '7', 'reblogs'])).toBe(true);

    discardExternalFeedSessionForTests();
    const failed = harness({
      key: 'list:4',
      items: ['100', '80'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { following: true })],
      }),
    });
    const failedPage = deferHistory({
      statuses: [compactStatus('90', '9', { content: '<p>author</p>' })],
      accounts: [account('9')],
      relationships: [wireRelationship('9', { following: false })],
    });

    failed.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    failed.dispatch({ type: ACCOUNT_UNFOLLOW_REQUEST, id: '9' });
    failed.dispatch({ type: ACCOUNT_UNFOLLOW_FAIL, id: '9' });
    failedPage.release();
    await settle();
    expect(failed.read().getIn(['relationships', '9', 'following'])).toBe(true);

    discardExternalFeedSessionForTests();
    const recovered = harness({
      key: 'list:4',
      items: ['100', '80'],
      permitted: false,
      relationships: failed.read().get('relationships'),
    });

    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('90', '9', { content: '<p>author</p>' })],
        accounts: [account('9')],
        relationships: [wireRelationship('9', { following: false })],
      },
    }));
    recovered.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    expect(recovered.read().getIn(['relationships', '9', 'following'])).toBe(false);
  });

  it('places and quotes from the same resolved relationship, including a page mute', async () => {
    const run = harness({ key: 'list:4', items: ['100', '80'], permitted: false });
    const page = deferHistory({
      statuses: [
        compactStatus('90', '9', { content: '<p>muted</p>' }),
        compactStatus('85', '8', { content: '<p>neighbour</p>' }),
      ],
      accounts: [account('9'), account('8')],
      relationships: [wireRelationship('9', { muting: true })],
    });

    run.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    page.release();
    await settle();
    expect(run.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '80']);
    expect(run.read().get('statuses').has('90')).toBe(false);

    discardExternalFeedSessionForTests();
    const cached = harness({
      key: 'list:4',
      items: ['100', '80'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { muting: false })],
      }),
    });

    mockApi(() => ({
      status: 200,
      data: {
        statuses: [
          compactStatus('90', '9', { content: '<p>muted</p>' }),
          compactStatus('84', '4', { content: '<p>neighbour</p>' }),
        ],
        accounts: [account('9'), account('4')],
        relationships: [wireRelationship('9', { muting: true })],
      },
    }));
    cached.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    expect(cached.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '84', '80']);
    expect(cached.read().getIn(['relationships', '9', 'muting'])).toBe(false);

    discardExternalFeedSessionForTests();
    const localBlock = harness({
      key: 'list:4',
      items: ['100', '80'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { blocking: false })],
      }),
    });
    const localPage = deferHistory({
      statuses: [compactStatus('90', '9', { content: '<p>author</p>' }), compactStatus('84', '4', { content: '<p>neighbour</p>' })],
      accounts: [account('9'), account('4')],
      relationships: [wireRelationship('9', { blocking: false })],
    });

    localBlock.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    localBlock.dispatch({
      type: ACCOUNT_BLOCK_SUCCESS,
      relationship: wireRelationship('9', { blocking: true }),
      statuses: ImmutableMap(),
    });
    localPage.release();
    await settle();
    expect(localBlock.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '84', '80']);
    expect(localBlock.read().getIn(['relationships', '9', 'blocking'])).toBe(true);

    discardExternalFeedSessionForTests();
    const cleared = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

    cleared.dispatch(importFetchedStatuses([
      status('30', { account: account('3'), content: '<p>NEW</p>', quote_muted: true, poll }),
    ]));
    cleared.dispatch(importFetchedAccounts([account('3')]));
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('85', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' })],
        referenced_statuses: [compactStatus('30', '3', { content: '<p>NEW</p>', poll })],
        accounts: [account('8')],
        relationships: [wireRelationship('3', { muting: false, blocking: false, blocked_by: false, domain_blocking: false })],
      },
    }));
    cleared.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    const clearedState = cleared.read();
    const parent = shownStatus(clearedState, '85');

    expect(clearedState.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '80']);
    expect(clearedState.getIn(['accounts', '3', 'username'])).toBe('user3');
    expect(clearedState.getIn(['statuses', '30', 'quote_muted'])).toBe(false);
    expect(clearedState.getIn(['statuses', '30', 'content'])).toBe('<p>NEW</p>');
    expect(parent).not.toBeNull();
    expect(quoteMasked(clearedState, parent)).toBe(false);

    discardExternalFeedSessionForTests();
    const remoteMute = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

    remoteMute.dispatch(importFetchedStatuses([
      status('30', { account: account('3'), content: '<p>NEW</p>', quote_muted: false, poll }),
    ]));
    remoteMute.dispatch(importFetchedAccounts([account('3')]));
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('85', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' })],
        referenced_statuses: [compactStatus('30', '3', { content: '<p>NEW</p>', poll })],
        accounts: [account('8')],
        relationships: [wireRelationship('3', { muting: true })],
      },
    }));
    remoteMute.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    const remoteState = remoteMute.read();
    const remoteParent = shownStatus(remoteState, '85');

    expect(remoteState.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '80']);
    expect(remoteState.getIn(['statuses', '30', 'quote_muted'])).toBe(true);
    expect(remoteState.getIn(['relationships', '3', 'muting'])).toBe(true);
    expect(quoteMasked(remoteState, remoteParent)).toBe(true);

    discardExternalFeedSessionForTests();
    const missing = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

    missing.dispatch(importFetchedStatuses([
      status('30', { account: account('3'), content: '<p>NEW</p>', quote_muted: true, poll }),
    ]));
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('85', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' })],
        referenced_statuses: [compactStatus('30', '3', { content: '<p>NEW</p>', poll })],
        accounts: [account('8'), account('3')],
      },
    }));
    missing.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    expect(missing.read().getIn(['statuses', '30', 'quote_muted'])).toBe(true);

    discardExternalFeedSessionForTests();
    const partial = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

    partial.dispatch(importFetchedStatuses([
      status('30', { account: account('3'), content: '<p>NEW</p>', quote_muted: true, poll }),
    ]));
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('85', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' })],
        referenced_statuses: [compactStatus('30', '3', { content: '<p>NEW</p>', poll })],
        accounts: [account('8'), account('3')],
        relationships: [{ id: '3', subscribing: true }],
      },
    }));
    partial.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    expect(partial.read().getIn(['statuses', '30', 'quote_muted'])).toBe(true);

    discardExternalFeedSessionForTests();
    const nestedQuote = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

    nestedQuote.dispatch(importFetchedStatuses([
      status('15', { account: account('6'), content: '<p>quoted</p>', quote_muted: true }),
      status('30', { account: account('3'), content: '<p>boosted</p>', quote_id: '15' }),
    ]));
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('85', '8', { content: '<p>boost</p>', reblog: '30' })],
        referenced_statuses: [
          compactStatus('30', '3', { content: '<p>boosted</p>', quote_id: '15' }),
          compactStatus('15', '6', { content: '<p>quoted</p>' }),
        ],
        accounts: [account('8'), account('3'), account('6')],
        relationships: [wireRelationship('6', { muting: false, blocking: false, blocked_by: false, domain_blocking: false })],
      },
    }));
    nestedQuote.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    const nestedState = nestedQuote.read();
    const boost = shownStatus(nestedState, '85');

    expect(nestedState.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '80']);
    expect(nestedState.getIn(['statuses', '15', 'quote_muted'])).toBe(false);
    expect(nestedState.getIn(['statuses', '15', 'content'])).toBe('<p>quoted</p>');
    expect(boost).not.toBeNull();
    expect(quoteMasked(nestedState, boost)).toBe(false);

    discardExternalFeedSessionForTests();
    const followPending = harness({
      key: 'list:4',
      items: ['100', '80'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('3', { following: false, muting: false })],
      }),
    });

    followPending.dispatch(importFetchedStatuses([
      status('30', { account: account('3'), content: '<p>NEW</p>', quote_muted: false, poll }),
    ]));
    followPending.dispatch({ type: ACCOUNT_FOLLOW_REQUEST, id: '3', locked: false });
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('85', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' })],
        referenced_statuses: [compactStatus('30', '3', { content: '<p>NEW</p>', poll })],
        accounts: [account('8')],
        relationships: [wireRelationship('3', { following: false, muting: true })],
      },
    }));
    followPending.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    const followState = followPending.read();
    const followParent = shownStatus(followState, '85');

    expect(followState.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '80']);
    expect(followState.getIn(['relationships', '3', 'following'])).toBe(true);
    expect(followState.getIn(['relationships', '3', 'muting'])).toBe(true);
    expect(followState.getIn(['statuses', '30', 'quote_muted'])).toBe(true);
    expect(quoteMasked(followState, followParent)).toBe(true);

    discardExternalFeedSessionForTests();
    const keptMute = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

    keptMute.dispatch(importFetchedStatuses([
      status('90', { account: account('9'), content: '<p>kept</p>', quote_muted: true }),
    ]));
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('90', '9', { content: '<p>kept</p>' }), compactStatus('84', '4', { content: '<p>neighbour</p>' })],
        accounts: [account('9'), account('4')],
      },
    }));
    keptMute.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    expect(keptMute.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '84', '80']);
    expect(keptMute.read().getIn(['statuses', '90', 'quote_muted'])).toBe(true);
    expect(keptMute.read().getIn(['statuses', '90', 'content'])).toBe('<p>kept</p>');
  });

  it('keeps a mute saved by another history page and clears a quote without its body', async () => {
    let releaseHome;
    const home = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path !== '/api/v1/timelines/home') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          releaseHome = () => resolve({
            status: 200,
            data: {
              statuses: [
                compactStatus('150', '9', { content: '<p>hidden</p>' }),
                compactStatus('140', '4', { content: '<p>live</p>' }),
              ],
              accounts: [account('9'), account('4')],
              relationships: [wireRelationship('9', { muting: false })],
            },
          });
        });
      },
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    home.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    home.dispatch({
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('9', { muting: true, muting_notifications: true })],
    });
    releaseHome();
    await settle();
    expect(home.read().getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '140', '100']);
    expect(home.read().getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(home.read().getIn(['relationships', '9', 'muting_notifications'])).toBe(true);

    discardExternalFeedSessionForTests();
    const remute = harness({
      key: 'list:4',
      items: ['100', '80'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { muting: true, muting_notifications: true })],
      }),
    });
    remute.dispatch(importFetchedStatuses([
      status('30', { account: account('9'), content: '<p>quoted</p>', quote_muted: false }),
    ]));
    const remutePage = deferHistory({
      statuses: [compactStatus('85', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' })],
      referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
      accounts: [account('8'), account('9')],
      relationships: [wireRelationship('9', { muting: true, muting_notifications: false })],
    });

    remute.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    remute.dispatch({
      type: ACCOUNT_MUTE_SUCCESS,
      relationship: wireRelationship('9', { muting: true, muting_notifications: true }),
      statuses: ImmutableMap(),
    });
    remutePage.release();
    await settle();
    expect(remute.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '80']);
    expect(remute.read().getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(remute.read().getIn(['relationships', '9', 'muting_notifications'])).toBe(true);
    expect(remute.read().getIn(['statuses', '30', 'quote_muted'])).toBe(true);

    discardExternalFeedSessionForTests();
    const omitted = harness({ key: 'list:4', items: ['100', '80'], permitted: false });

    omitted.dispatch(importFetchedStatuses([
      status('30', { account: account('3'), content: '<p>NEW</p>', quote_muted: true, poll }),
    ]));
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('85', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' })],
        accounts: [account('8'), account('3')],
        relationships: [wireRelationship('3')],
      },
    }));
    omitted.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    const omittedState = omitted.read();
    const parent = shownStatus(omittedState, '85');

    expect(omittedState.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '80']);
    expect(omittedState.getIn(['statuses', '30', 'quote_muted'])).toBe(false);
    expect(omittedState.getIn(['statuses', '30', 'content'])).toBe('<p>NEW</p>');
    expect(quoteMasked(omittedState, parent)).toBe(false);

    discardExternalFeedSessionForTests();
    const cachedFalse = harness({
      key: 'list:4',
      items: ['100', '80'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('3')],
      }),
    });

    cachedFalse.dispatch(importFetchedStatuses([
      status('30', { account: account('3'), content: '<p>NEW</p>', quote_muted: true, poll }),
      status('90', { account: account('3'), content: '<p>primary</p>', quote_muted: true }),
    ]));
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [
          compactStatus('85', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
          compactStatus('90', '3', { content: '<p>primary</p>' }),
        ],
        referenced_statuses: [compactStatus('30', '3', { content: '<p>NEW</p>', poll })],
        accounts: [account('8'), account('3')],
        relationships: [{ id: '3', subscribing: true }],
      },
    }));
    cachedFalse.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    expect(cachedFalse.read().getIn(['statuses', '30', 'quote_muted'])).toBe(true);
    expect(cachedFalse.read().getIn(['statuses', '90', 'quote_muted'])).toBe(true);
    expect(quoteMasked(cachedFalse.read(), shownStatus(cachedFalse.read(), '85'))).toBe(true);

    discardExternalFeedSessionForTests();
    const pendingBlock = harness({
      key: 'list:4',
      items: ['100', '80'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('3')],
      }),
    });

    pendingBlock.dispatch(importFetchedStatuses([
      status('30', { account: account('3'), content: '<p>NEW</p>', quote_muted: true, poll }),
      status('90', { account: account('3'), content: '<p>primary</p>', quote_muted: true }),
    ]));
    pendingBlock.dispatch({ type: ACCOUNT_BLOCK_REQUEST, id: '3' });
    pendingBlock.dispatch({ type: ACCOUNT_UNBLOCK_REQUEST, id: '3' });
    pendingBlock.dispatch({ type: ACCOUNT_BLOCK_FAIL, id: '3' });
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [
          compactStatus('85', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
          compactStatus('90', '3', { content: '<p>primary</p>' }),
        ],
        referenced_statuses: [compactStatus('30', '3', { content: '<p>NEW</p>', poll })],
        accounts: [account('8'), account('3')],
      },
    }));
    pendingBlock.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    expect(pendingBlock.read().getIn(['statuses', '30', 'quote_muted'])).toBe(true);
    expect(pendingBlock.read().getIn(['statuses', '90', 'quote_muted'])).toBe(true);
    expect(quoteMasked(pendingBlock.read(), shownStatus(pendingBlock.read(), '85'))).toBe(true);

    discardExternalFeedSessionForTests();
    const partialFetch = harness({
      key: 'list:4',
      items: ['100', '80'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('3')],
      }),
    });

    partialFetch.dispatch(importFetchedStatuses([
      status('30', { account: account('3'), content: '<p>NEW</p>', quote_muted: true, poll }),
    ]));
    const partialPage = deferHistory({
      statuses: [compactStatus('85', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' })],
      referenced_statuses: [compactStatus('30', '3', { content: '<p>NEW</p>', poll })],
      accounts: [account('8'), account('3')],
    });

    partialFetch.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    partialFetch.dispatch({
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [{ id: '3', subscribing: true }],
    });
    partialPage.release();
    await settle();
    expect(partialFetch.read().getIn(['statuses', '30', 'quote_muted'])).toBe(true);
    expect(quoteMasked(partialFetch.read(), shownStatus(partialFetch.read(), '85'))).toBe(true);
  });

  it('does not let an older home page clear a mute a later list adopted', async () => {
    let releaseHome;
    const both = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      timelines: { 'list:4': timelineRecord(['100', '80']) },
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseHome = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('150', '9', { content: '<p>hidden</p>' }),
                  compactStatus('140', '4', { content: '<p>live</p>' }),
                ],
                accounts: [account('9'), account('4')],
                relationships: [wireRelationship('9', { muting: false, following: false })],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return Promise.resolve({
            status: 200,
            data: {
              statuses: [compactStatus('85', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' })],
              referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
              accounts: [account('8'), account('9')],
              relationships: [wireRelationship('9', { muting: true })],
            },
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    both.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    both.dispatch({ type: ACCOUNT_FOLLOW_REQUEST, id: '9', locked: false });
    both.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    const muteSequence = both.read().getIn(['relationships', '__historyTouch', '9', 'fetched', 'muting']);
    expect(muteSequence).toBeGreaterThan(0);
    both.dispatch({ type: ACCOUNT_SUBSCRIBE_REQUEST, id: '9' });
    both.dispatch({ type: ACCOUNT_SUBSCRIBE_FAIL, id: '9' });
    both.dispatch({
      type: ACCOUNT_SUBSCRIBE_SUCCESS,
      relationship: wireRelationship('9', { muting: true, following: true, subscribing: true }),
    });
    expect(both.read().getIn(['relationships', '__historyTouch', '9', 'fetched', 'muting'])).toBe(muteSequence);
    releaseHome();
    await settle();
    const state = both.read();
    const listParent = shownStatus(state, '85');

    expect(state.getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '140', '100']);
    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '80']);
    expect(state.getIn(['relationships', '9', 'following'])).toBe(true);
    expect(state.getIn(['relationships', '9', 'subscribing'])).toBe(true);
    expect(state.getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(state.getIn(['relationships', '__historyTouch', '9', 'fetched', 'muting'])).toBe(muteSequence);
    expect(state.getIn(['statuses', '30', 'quote_muted'])).toBe(true);
    expect(quoteMasked(state, listParent)).toBe(true);

    discardExternalFeedSessionForTests();
    const quiet = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: state.get('relationships'),
      statuses: { 30: state.getIn(['statuses', '30']) },
    });

    mockApi((path) => {
      if (path !== '/api/v1/timelines/home') {
        return { status: 200, data: [] };
      }

      return {
        status: 200,
        data: {
          statuses: [compactStatus('150', '9', { content: '<p>visible</p>' }), compactStatus('140', '4', { content: '<p>live</p>' })],
          accounts: [account('9'), account('4')],
          relationships: [wireRelationship('9', { muting: false, following: true })],
        },
      };
    });
    quiet.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await settle();
    expect(quiet.read().getIn(['relationships', '9', 'muting'])).toBe(false);
    expect(quiet.read().getIn(['timelines', 'home', 'items']).toArray()).toContain('150');
  });

  it('keeps an adoption that already existed when another operation starts', async () => {
    let release;
    const seeded = relationshipsReducer(undefined, {
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('9', { muting: false, following: true })],
    });
    const run = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: seeded,
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path !== '/api/v1/timelines/home') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          release = () => resolve({
            status: 200,
            data: {
              statuses: [compactStatus('150', '9', { content: '<p>now muted</p>' })],
              accounts: [account('9')],
              relationships: [wireRelationship('9', { muting: false, following: true, note: 'from page' })],
            },
          });
        });
      },
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    run.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    run.dispatch({ type: ACCOUNT_SUBSCRIBE_REQUEST, id: '9' });
    release();
    await settle();
    expect(run.read().getIn(['relationships', '9', 'note'])).toBe('from page');
    expect(run.read().getIn(['relationships', '9', 'subscribing'])).toBe(true);
    expect(run.read().getIn(['timelines', 'home', 'items']).toArray()).toContain('150');
  });

  it('keeps a stored quote mute when another history only completes the relationship from cache', async () => {
    let releaseHome;
    const cached = relationshipsReducer(undefined, {
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('3')],
    });
    const quoted = [
      status('30', { account: account('3'), content: '<p>quoted</p>', quote_muted: true, poll }),
      status('160', { account: account('3'), content: '<p>primary</p>', quote_muted: true }),
    ];
    const both = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: cached,
      timelines: { 'list:4': timelineRecord(['100', '80']) },
    });

    both.dispatch(importFetchedStatuses(quoted));
    expect(both.read().getIn(['statuses', '30', 'account'])).toBe('3');
    expect(both.read().getIn(['polls', poll.id, 'options']).size).toBe(2);

    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseHome = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('160', '3', { content: '<p>primary</p>' }),
                  compactStatus('150', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                  compactStatus('140', '4', { content: '<p>live</p>' }),
                ],
                referenced_statuses: [compactStatus('30', '3', { content: '<p>quoted</p>', poll })],
                accounts: [account('3'), account('8'), account('4')],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return Promise.resolve({
            status: 200,
            data: {
              statuses: [
                compactStatus('90', '3', { content: '<p>author</p>' }),
                compactStatus('85', '4', { content: '<p>neighbour</p>' }),
              ],
              accounts: [account('3'), account('4')],
              relationships: [{ id: '3', subscribing: true }],
            },
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    both.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    both.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await settle();
    expect(both.read().getIn(['relationships', '3', 'subscribing'])).toBe(true);
    expect(both.read().getIn(['relationships', '3', 'muting'])).toBe(false);
    releaseHome();
    await settle();
    const state = both.read();
    const homeItems = state.getIn(['timelines', 'home', 'items']).toArray();
    const parent = shownStatus(state, '150');

    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '85', '80']);
    expect(homeItems).toEqual(['200', '160', '150', '140', '100']);
    expect(state.getIn(['statuses', '30', 'quote_muted'])).toBe(true);
    expect(state.getIn(['statuses', '160', 'quote_muted'])).toBe(true);
    expect(parent.getIn(['quote', 'id'])).toBe('30');
    expect(parent.getIn(['quote', 'account', 'id'])).toBe('3');
    expect(quoteMasked(state, parent)).toBe(true);

    discardExternalFeedSessionForTests();
    let releaseDomain;
    const domain = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: cached,
    });

    domain.dispatch(importFetchedStatuses(quoted));

    api.mockImplementation(() => ({
      get: (path) => {
        if (path !== '/api/v1/timelines/home') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          releaseDomain = () => resolve({
            status: 200,
            data: {
              statuses: [
                compactStatus('160', '3', { content: '<p>primary</p>' }),
                compactStatus('150', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                compactStatus('140', '4', { content: '<p>live</p>' }),
              ],
              referenced_statuses: [compactStatus('30', '3', { content: '<p>quoted</p>', poll })],
              accounts: [account('3'), account('8'), account('4')],
            },
          });
        });
      },
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    domain.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    domain.dispatch({ type: DOMAIN_UNBLOCK_SUCCESS, domain: 'example.com', accounts: ['3'] });
    releaseDomain();
    await settle();
    const unblocked = domain.read();

    expect(unblocked.getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '160', '150', '140', '100']);
    expect(unblocked.getIn(['statuses', '30', 'quote_muted'])).toBe(true);
    expect(unblocked.getIn(['statuses', '160', 'quote_muted'])).toBe(true);
    const domainParent = shownStatus(unblocked, '150');
    expect(domainParent.getIn(['quote', 'account', 'id'])).toBe('3');
    expect(quoteMasked(unblocked, domainParent)).toBe(true);

    discardExternalFeedSessionForTests();
    const cleared = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: cached,
    });

    cleared.dispatch(importFetchedStatuses(quoted));
    mockApi(() => ({
      status: 200,
      data: {
        statuses: [
          compactStatus('160', '3', { content: '<p>primary</p>' }),
          compactStatus('150', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
          compactStatus('140', '4', { content: '<p>live</p>' }),
        ],
        referenced_statuses: [compactStatus('30', '3', { content: '<p>quoted</p>', poll })],
        accounts: [account('3'), account('8'), account('4')],
        relationships: [wireRelationship('3')],
      },
    }));
    cleared.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await settle();
    const clearedState = cleared.read();
    const clearedParent = shownStatus(clearedState, '150');

    expect(clearedState.getIn(['statuses', '30', 'quote_muted'])).toBe(false);
    expect(clearedState.getIn(['statuses', '160', 'quote_muted'])).toBe(false);
    expect(clearedParent.getIn(['quote', 'id'])).toBe('30');
    expect(quoteMasked(clearedState, clearedParent)).toBe(false);
  });

  const memberPost = (_path, body) => Promise.resolve({
    status: 200,
    data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
  });

  it('uses request order, not arrival count, when two histories adopt a mute', async () => {
    let releaseHome;
    let releaseList;
    const both = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      timelines: { 'list:4': timelineRecord(['100', '80']) },
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseHome = () => resolve({
              status: 200,
              data: {
                statuses: [compactStatus('150', '9', { content: '<p>author</p>' }), compactStatus('140', '4', { content: '<p>live</p>' })],
                accounts: [account('9'), account('4')],
                relationships: [wireRelationship('9', { muting: false, following: false })],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return new Promise(resolve => {
            releaseList = () => resolve({
              status: 200,
              data: {
                statuses: [compactStatus('90', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' })],
                referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
                accounts: [account('8'), account('9')],
                relationships: [wireRelationship('9', { muting: true, following: false })],
              },
            });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: memberPost,
    }));
    both.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    both.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    both.dispatch({ type: ACCOUNT_FOLLOW_REQUEST, id: '9', locked: false });
    releaseHome();
    await settle();
    releaseList();
    await settle();
    const state = both.read();

    expect(state.getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(state.getIn(['relationships', '9', 'following'])).toBe(true);
    expect(state.getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '150', '140', '100']);
    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '80']);
    expect(shownStatus(state, '90').getIn(['quote', 'account', 'id'])).toBe('9');
    expect(quoteMasked(state, shownStatus(state, '90'))).toBe(true);

    discardExternalFeedSessionForTests();
    let releaseEarlyList;
    let releaseLateHome;
    const reverse = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { muting: false })],
      }),
      timelines: { 'list:4': timelineRecord(['100', '80']) },
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseLateHome = () => resolve({
              status: 200,
              data: {
                statuses: [compactStatus('150', '9', { content: '<p>author</p>' }), compactStatus('140', '4', { content: '<p>live</p>' })],
                accounts: [account('9'), account('4')],
                relationships: [wireRelationship('9', { muting: false })],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return new Promise(resolve => {
            releaseEarlyList = () => resolve({
              status: 200,
              data: {
                statuses: [compactStatus('90', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' })],
                referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
                accounts: [account('8'), account('9')],
                relationships: [wireRelationship('9', { muting: true })],
              },
            });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: memberPost,
    }));
    reverse.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    reverse.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    releaseEarlyList();
    await settle();
    releaseLateHome();
    await settle();

    expect(reverse.read().getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(reverse.read().getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '140', '100']);
    expect(quoteMasked(reverse.read(), shownStatus(reverse.read(), '90'))).toBe(true);

    discardExternalFeedSessionForTests();
    let releasePartial;
    let releaseFull;
    const partial = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { muting: false })],
      }),
      timelines: { 'list:4': timelineRecord(['100', '80']) },
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseFull = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('155', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                  compactStatus('150', '9', { content: '<p>author</p>' }),
                  compactStatus('140', '4', { content: '<p>live</p>' }),
                ],
                referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
                accounts: [account('8'), account('9'), account('4')],
                relationships: [wireRelationship('9', { muting: true })],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return new Promise(resolve => {
            releasePartial = () => resolve({
              status: 200,
              data: {
                statuses: [compactStatus('90', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' })],
                referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
                accounts: [account('8'), account('9')],
                relationships: [{ id: '9', subscribing: true }],
              },
            });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: memberPost,
    }));
    partial.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    partial.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    releasePartial();
    await settle();
    expect(partial.read().getIn(['relationships', '9', 'subscribing'])).toBe(true);
    expect(partial.read().getIn(['relationships', '9', 'muting'])).toBe(false);
    releaseFull();
    await settle();

    expect(partial.read().getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(partial.read().getIn(['relationships', '9', 'subscribing'])).toBe(true);
    expect(partial.read().getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '155', '140', '100']);
    expect(quoteMasked(partial.read(), shownStatus(partial.read(), '155'))).toBe(true);
  });

  it('does not let a pending block hide a confirmed block, and keeps a successful unblock', async () => {
    let release;
    const pending = harness({
      key: 'list:4',
      items: ['200', '100'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { blocking: false })],
      }),
    });

    pending.dispatch(importFetchedStatuses([
      status('30', { account: account('9'), content: '<p>quoted</p>' }),
    ]));
    api.mockImplementation(() => ({
      get: (path) => {
        if (path !== '/api/v1/timelines/list/4') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          release = () => resolve({
            status: 200,
            data: {
              statuses: [
                compactStatus('150', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                compactStatus('140', '4', { content: '<p>neighbour</p>' }),
                compactStatus('130', '9', { content: '<p>direct</p>' }),
                compactStatus('120', '7', { content: '<p>boost</p>', reblog: '110' }),
              ],
              referenced_statuses: [
                compactStatus('30', '9', { content: '<p>quoted</p>' }),
                compactStatus('110', '9', { content: '<p>original</p>' }),
              ],
              accounts: [account('8'), account('4'), account('9'), account('7')],
              relationships: [wireRelationship('9', { blocking: true })],
            },
          });
        });
      },
      post: memberPost,
    }));
    pending.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    pending.dispatch({ type: ACCOUNT_BLOCK_REQUEST, id: '9' });
    release();
    await settle();
    const blocked = pending.read();

    expect(blocked.getIn(['relationships', '9', 'blocking'])).toBe(true);
    expect(blocked.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['200', '150', '140', '100']);
    expect(shownStatus(blocked, '150').getIn(['quote', 'account', 'id'])).toBe('9');
    expect(quoteMasked(blocked, shownStatus(blocked, '150'))).toBe(true);
    pending.dispatch({ type: ACCOUNT_BLOCK_FAIL, id: '9', error: new Error('offline') });
    expect(pending.read().getIn(['relationships', '9', 'blocking'])).toBe(true);

    discardExternalFeedSessionForTests();
    let releaseUnblock;
    const unblocking = harness({
      key: 'list:4',
      items: ['200', '100'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: ACCOUNT_BLOCK_SUCCESS,
        relationship: wireRelationship('9', { blocking: true }),
      }),
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path !== '/api/v1/timelines/list/4') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          releaseUnblock = () => resolve({
            status: 200,
            data: {
              statuses: [
                compactStatus('150', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                compactStatus('130', '9', { content: '<p>direct</p>' }),
                compactStatus('140', '4', { content: '<p>neighbour</p>' }),
              ],
              referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
              accounts: [account('8'), account('9'), account('4')],
              relationships: [wireRelationship('9', { blocking: false })],
            },
          });
        });
      },
      post: memberPost,
    }));
    unblocking.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    unblocking.dispatch({ type: ACCOUNT_UNBLOCK_REQUEST, id: '9' });
    releaseUnblock();
    await settle();

    expect(unblocking.read().getIn(['relationships', '9', 'blocking'])).toBe(true);
    expect(unblocking.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['200', '150', '140', '100']);
    expect(quoteMasked(unblocking.read(), shownStatus(unblocking.read(), '150'))).toBe(true);

    discardExternalFeedSessionForTests();
    let releaseOldBlock;
    const unblocked = harness({
      key: 'list:4',
      items: ['200', '100'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: ACCOUNT_BLOCK_SUCCESS,
        relationship: wireRelationship('9', { blocking: true }),
      }),
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path !== '/api/v1/timelines/list/4') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          releaseOldBlock = () => resolve({
            status: 200,
            data: {
              statuses: [
                compactStatus('130', '9', { content: '<p>direct</p>' }),
                compactStatus('140', '4', { content: '<p>neighbour</p>' }),
              ],
              accounts: [account('9'), account('4')],
              relationships: [wireRelationship('9', { blocking: true })],
            },
          });
        });
      },
      post: memberPost,
    }));
    unblocked.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    unblocked.dispatch({
      type: ACCOUNT_UNBLOCK_SUCCESS,
      relationship: wireRelationship('9', { blocking: false }),
    });
    releaseOldBlock();
    await settle();

    expect(unblocked.read().getIn(['relationships', '9', 'blocking'])).toBe(false);
    expect(unblocked.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['200', '140', '130', '100']);
  });

  it('keeps a notification toggle that returns to its previous value', async () => {
    let release;
    const run = harness({
      key: 'list:4',
      items: ['200', '100'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { following: true, notifying: false, muting: false })],
      }),
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path !== '/api/v1/timelines/list/4') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          release = () => resolve({
            status: 200,
            data: {
              statuses: [
                compactStatus('150', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                compactStatus('140', '4', { content: '<p>live</p>' }),
              ],
              referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
              accounts: [account('8'), account('4'), account('9')],
              relationships: [wireRelationship('9', { following: true, notifying: true, muting: true })],
            },
          });
        });
      },
      post: memberPost,
    }));
    run.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    run.dispatch({ type: ACCOUNT_NOTIFICATIONS_REQUEST, id: '9', field: 'notifying' });
    run.dispatch({
      type: ACCOUNT_NOTIFICATIONS_SUCCESS,
      id: '9',
      field: 'notifying',
      relationship: wireRelationship('9', { following: true, notifying: true, muting: false }),
    });
    run.dispatch({ type: ACCOUNT_NOTIFICATIONS_REQUEST, id: '9', field: 'notifying' });
    run.dispatch({
      type: ACCOUNT_NOTIFICATIONS_SUCCESS,
      id: '9',
      field: 'notifying',
      relationship: wireRelationship('9', { following: true, notifying: false, muting: false }),
    });
    release();
    await settle();

    expect(run.read().getIn(['relationships', '9', 'notifying'])).toBe(false);
    expect(run.read().getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(run.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['200', '150', '140', '100']);
    expect(quoteMasked(run.read(), shownStatus(run.read(), '150'))).toBe(true);

    discardExternalFeedSessionForTests();
    let releaseFail;
    const failed = harness({
      key: 'list:4',
      items: ['200', '100'],
      permitted: false,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { following: true, notifying: false })],
      }),
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path !== '/api/v1/timelines/list/4') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          releaseFail = () => resolve({
            status: 200,
            data: {
              statuses: [
                compactStatus('150', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                compactStatus('140', '4', { content: '<p>live</p>' }),
              ],
              referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
              accounts: [account('8'), account('4'), account('9')],
              relationships: [wireRelationship('9', { following: true, notifying: true, notifying_reblogs: true })],
            },
          });
        });
      },
      post: memberPost,
    }));
    failed.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    failed.dispatch({ type: ACCOUNT_NOTIFICATIONS_REQUEST, id: '9', field: 'notifying' });
    failed.dispatch({ type: ACCOUNT_NOTIFICATIONS_FAIL, id: '9', field: 'notifying', error: new Error('offline') });
    releaseFail();
    await settle();

    expect(failed.read().getIn(['relationships', '9', 'notifying'])).toBe(true);
    expect(failed.read().getIn(['relationships', '9', 'notifying_reblogs'])).toBe(true);
  });

  it('keeps a non-history mute when an older history page arrives later', async () => {
    let releaseHome;
    let releaseList;
    const both = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { muting: false })],
      }),
      timelines: { 'list:4': timelineRecord(['100', '80']) },
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseHome = () => resolve({
              status: 200,
              data: {
                statuses: [compactStatus('150', '9', { content: '<p>author</p>' }), compactStatus('140', '4', { content: '<p>live</p>' })],
                accounts: [account('9'), account('4')],
                relationships: [wireRelationship('9', { muting: false })],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return new Promise(resolve => {
            releaseList = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('90', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                  compactStatus('85', '9', { content: '<p>direct</p>' }),
                  compactStatus('84', '4', { content: '<p>neighbour</p>' }),
                ],
                referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
                accounts: [account('8'), account('9'), account('4')],
                relationships: [wireRelationship('9', { muting: false })],
              },
            });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: memberPost,
    }));
    both.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    both.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    releaseHome();
    await settle();
    both.dispatch({
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('9', { muting: true })],
    });
    expect(both.read().getIn(['relationships', '__historyTouch', '9', 'fetched', 'muting'])).toBeUndefined();
    releaseList();
    await settle();
    const state = both.read();

    expect(state.getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '84', '80']);
    expect(shownStatus(state, '90').getIn(['quote', 'account', 'id'])).toBe('9');
    expect(quoteMasked(state, shownStatus(state, '90'))).toBe(true);
  });

  it('keeps a mute saved by a note success when an older history page arrives', async () => {
    let releaseHome;
    let releaseList;
    const both = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { muting: false })],
      }),
      timelines: { 'list:4': timelineRecord(['100', '80']) },
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseHome = () => resolve({
              status: 200,
              data: {
                statuses: [compactStatus('150', '9', { content: '<p>author</p>' }), compactStatus('140', '4', { content: '<p>live</p>' })],
                accounts: [account('9'), account('4')],
                relationships: [wireRelationship('9', { muting: false })],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return new Promise(resolve => {
            releaseList = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('90', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                  compactStatus('86', '7', { content: '<p>boost</p>', reblog: '110' }),
                  compactStatus('85', '9', { content: '<p>direct</p>' }),
                  compactStatus('84', '4', { content: '<p>neighbour</p>' }),
                ],
                referenced_statuses: [
                  compactStatus('30', '9', { content: '<p>quoted</p>' }),
                  compactStatus('110', '9', { content: '<p>original</p>' }),
                ],
                accounts: [account('8'), account('7'), account('9'), account('4')],
                relationships: [wireRelationship('9', { muting: false, note: '' })],
              },
            });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: memberPost,
    }));
    both.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    both.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    releaseHome();
    await settle();
    both.dispatch({
      type: ACCOUNT_NOTE_SUBMIT_SUCCESS,
      relationship: wireRelationship('9', { muting: true, note: 'kept' }),
    });
    expect(both.read().getIn(['relationships', '9', 'note'])).toBe('kept');
    expect(both.read().getIn(['relationships', '__historyTouch', '9', 'fetched', 'muting'])).toBeUndefined();
    releaseList();
    await settle();
    const state = both.read();

    expect(state.getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(state.getIn(['relationships', '9', 'note'])).toBe('kept');
    expect(state.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '84', '80']);
    expect(quoteMasked(state, shownStatus(state, '90'))).toBe(true);
  });

  it('keeps a cold non-history mute when another field is pending', async () => {
    let releaseHome;
    const home = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path !== '/api/v1/timelines/home') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          releaseHome = () => resolve({
            status: 200,
            data: {
              statuses: [
                compactStatus('155', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                compactStatus('150', '9', { content: '<p>direct</p>' }),
                compactStatus('145', '7', { content: '<p>boost</p>', reblog: '110' }),
                compactStatus('140', '4', { content: '<p>live</p>' }),
              ],
              referenced_statuses: [
                compactStatus('30', '9', { content: '<p>quoted</p>' }),
                compactStatus('110', '9', { content: '<p>original</p>' }),
              ],
              accounts: [account('8'), account('9'), account('7'), account('4')],
              relationships: [wireRelationship('9', { muting: false })],
            },
          });
        });
      },
      post: memberPost,
    }));
    home.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    home.dispatch({
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('9', { muting: true })],
    });
    home.dispatch({ type: ACCOUNT_SUBSCRIBE_REQUEST, id: '9' });
    releaseHome();
    await settle();
    const state = home.read();

    expect(state.getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(state.getIn(['relationships', '9', 'subscribing'])).toBe(true);
    expect(state.getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '155', '140', '100']);
    expect(quoteMasked(state, shownStatus(state, '155'))).toBe(true);
  });

  it('does not create history metadata for a relationship fetch with no prior touch', () => {
    const next = relationshipsReducer(undefined, {
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('9', { muting: true }), wireRelationship('4')],
    });

    expect(next.get('__historyTouch')).toBeUndefined();
    expect(next.getIn(['9', 'muting'])).toBe(true);
  });

  it('keeps a confirmed block while the block request is still pending', async () => {
    let releaseHome;
    let releaseList;
    const both = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { blocking: false })],
      }),
      timelines: { 'list:4': timelineRecord(['100', '80']) },
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseHome = () => resolve({
              status: 200,
              data: {
                statuses: [compactStatus('155', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }), compactStatus('140', '4', { content: '<p>live</p>' })],
                referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
                accounts: [account('8'), account('9'), account('4')],
                relationships: [wireRelationship('9', { blocking: true })],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return new Promise(resolve => {
            releaseList = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('90', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                  compactStatus('86', '7', { content: '<p>boost</p>', reblog: '110' }),
                  compactStatus('85', '9', { content: '<p>direct</p>' }),
                  compactStatus('84', '4', { content: '<p>neighbour</p>' }),
                ],
                referenced_statuses: [
                  compactStatus('30', '9', { content: '<p>quoted</p>' }),
                  compactStatus('110', '9', { content: '<p>original</p>' }),
                ],
                accounts: [account('8'), account('7'), account('9'), account('4')],
                relationships: [wireRelationship('9', { blocking: false })],
              },
            });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: memberPost,
    }));
    both.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    both.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    both.dispatch({ type: ACCOUNT_BLOCK_REQUEST, id: '9' });
    releaseHome();
    await settle();
    const blockStamp = both.read().getIn(['relationships', '__historyTouch', '9', 'fetched', 'blocking']);
    expect(blockStamp).toBeGreaterThan(0);
    releaseList();
    await settle();
    both.dispatch({
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('9', { blocking: false })],
    });
    both.dispatch({ type: ACCOUNT_BLOCK_FAIL, id: '9', error: new Error('offline') });
    const blocked = both.read();

    expect(blocked.getIn(['relationships', '9', 'blocking'])).toBe(true);
    expect(blocked.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '84', '80']);
    expect(quoteMasked(blocked, shownStatus(blocked, '90'))).toBe(true);
    expect(blocked.getIn(['relationships', '__historyTouch', '9', 'fetched', 'blocking'])).toBe(blockStamp);

    discardExternalFeedSessionForTests();
    let releaseTrue;
    const cold = harness({
      key: 'list:4',
      items: ['200', '100'],
      permitted: false,
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path !== '/api/v1/timelines/list/4') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          releaseTrue = () => resolve({
            status: 200,
            data: {
              statuses: [
                compactStatus('155', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                compactStatus('140', '4', { content: '<p>live</p>' }),
                compactStatus('130', '9', { content: '<p>direct</p>' }),
              ],
              referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
              accounts: [account('8'), account('4'), account('9')],
              relationships: [wireRelationship('9', { blocking: true })],
            },
          });
        });
      },
      post: memberPost,
    }));
    cold.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    cold.dispatch({
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('9', { blocking: false })],
    });
    cold.dispatch({ type: ACCOUNT_BLOCK_REQUEST, id: '9' });
    releaseTrue();
    await settle();

    expect(cold.read().getIn(['relationships', '9', 'blocking'])).toBe(true);
    expect(cold.read().getIn(['timelines', 'list:4', 'items']).toArray()).not.toContain('130');
  });

  it('lets a later cold history replace a mute an earlier history adopted', async () => {
    let releaseHome;
    let releaseList;
    const both = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      timelines: { 'list:4': timelineRecord(['100', '80']) },
    });

    both.dispatch(importFetchedStatuses([
      status('30', { account: account('9'), content: '<p>quoted</p>', quote_muted: true }),
    ]));
    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseHome = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('155', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                  compactStatus('150', '9', { content: '<p>direct</p>' }),
                  compactStatus('145', '7', { content: '<p>boost</p>', reblog: '110' }),
                  compactStatus('140', '4', { content: '<p>live</p>' }),
                ],
                referenced_statuses: [
                  compactStatus('30', '9', { content: '<p>quoted</p>' }),
                  compactStatus('110', '9', { content: '<p>original</p>' }),
                ],
                accounts: [account('8'), account('9'), account('7'), account('4')],
                relationships: [wireRelationship('9', { muting: true })],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return new Promise(resolve => {
            releaseList = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('90', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                  compactStatus('86', '7', { content: '<p>boost</p>', reblog: '110' }),
                  compactStatus('85', '9', { content: '<p>direct</p>' }),
                  compactStatus('84', '4', { content: '<p>neighbour</p>' }),
                ],
                referenced_statuses: [
                  compactStatus('30', '9', { content: '<p>quoted</p>' }),
                  compactStatus('110', '9', { content: '<p>original</p>' }),
                ],
                accounts: [account('8'), account('7'), account('9'), account('4')],
                relationships: [wireRelationship('9', { muting: false })],
              },
            });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: memberPost,
    }));
    both.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    both.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    releaseHome();
    await settle();
    const homeStamp = both.read().getIn(['relationships', '__historyTouch', '9', 'fetched', 'muting']);

    expect(homeStamp).toBeGreaterThan(0);
    expect(both.read().getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(both.read().getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '155', '140', '100']);
    releaseList();
    await settle();
    const cleared = both.read();

    expect(cleared.getIn(['relationships', '9', 'muting'])).toBe(false);
    expect(cleared.getIn(['relationships', '__historyTouch', '9', 'fetched', 'muting'])).toBeGreaterThan(homeStamp);
    expect(cleared.getIn(['statuses', '30', 'quote_muted'])).toBe(false);
    expect(quoteMasked(cleared, shownStatus(cleared, '90'))).toBe(false);
    expect(cleared.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '86', '85', '84', '80']);

    discardExternalFeedSessionForTests();
    let releaseEarlyList;
    let releaseLateHome;
    const reverse = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      timelines: { 'list:4': timelineRecord(['100', '80']) },
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseLateHome = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('155', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                  compactStatus('150', '9', { content: '<p>direct</p>' }),
                  compactStatus('140', '4', { content: '<p>live</p>' }),
                ],
                referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
                accounts: [account('8'), account('9'), account('4')],
                relationships: [wireRelationship('9', { muting: true })],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return new Promise(resolve => {
            releaseEarlyList = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('90', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                  compactStatus('85', '9', { content: '<p>direct</p>' }),
                  compactStatus('84', '4', { content: '<p>neighbour</p>' }),
                ],
                referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
                accounts: [account('8'), account('9'), account('4')],
                relationships: [wireRelationship('9', { muting: false })],
              },
            });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: memberPost,
    }));
    reverse.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    reverse.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    releaseEarlyList();
    await settle();
    const listStamp = reverse.read().getIn(['relationships', '__historyTouch', '9', 'fetched', 'muting']);
    expect(listStamp).toBeGreaterThan(0);
    releaseLateHome();
    await settle();

    expect(reverse.read().getIn(['relationships', '9', 'muting'])).toBe(false);
    expect(reverse.read().getIn(['relationships', '__historyTouch', '9', 'fetched', 'muting'])).toBe(listStamp);
    expect(reverse.read().getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '155', '150', '140', '100']);
    expect(reverse.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '85', '84', '80']);
  });

  it('keeps a cold mute from a note success, then allows a later quiet page to clear it', async () => {
    let releaseHome;
    const home = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path !== '/api/v1/timelines/home') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          releaseHome = () => resolve({
            status: 200,
            data: {
              statuses: [
                compactStatus('155', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                compactStatus('150', '9', { content: '<p>direct</p>' }),
                compactStatus('145', '7', { content: '<p>boost</p>', reblog: '110' }),
                compactStatus('140', '4', { content: '<p>live</p>' }),
              ],
              referenced_statuses: [
                compactStatus('30', '9', { content: '<p>quoted</p>' }),
                compactStatus('110', '9', { content: '<p>original</p>' }),
              ],
              accounts: [account('8'), account('9'), account('7'), account('4')],
              relationships: [wireRelationship('9', { muting: false })],
            },
          });
        });
      },
      post: memberPost,
    }));
    home.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    home.dispatch({
      type: ACCOUNT_NOTE_SUBMIT_SUCCESS,
      relationship: wireRelationship('9', { muting: true, note: 'kept' }),
    });
    expect(home.read().getIn(['relationships', '9', 'note'])).toBe('kept');
    home.dispatch({
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('9', { muting: true, note: 'kept' })],
    });
    releaseHome();
    await settle();
    const held = home.read();

    expect(held.getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(held.getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '155', '140', '100']);
    expect(quoteMasked(held, shownStatus(held, '155'))).toBe(true);

    discardExternalFeedSessionForTests();
    const quiet = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: held.get('relationships'),
    });

    mockApi(() => ({
      status: 200,
      data: {
        statuses: [compactStatus('150', '9', { content: '<p>direct</p>' }), compactStatus('140', '4', { content: '<p>live</p>' })],
        accounts: [account('9'), account('4')],
        relationships: [wireRelationship('9', { muting: false, note: 'kept' })],
      },
    }));
    quiet.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await settle();

    expect(quiet.read().getIn(['relationships', '9', 'muting'])).toBe(false);
    expect(quiet.read().getIn(['timelines', 'home', 'items']).toArray()).toContain('150');
  });

  it.each([
    ['notify', 'notifying'],
    ['notify_reblogs', 'notifying_reblogs'],
  ])('keeps an absent %s while that one toggle is pending', async (toggleKey, field) => {
    let releaseLater;
    let releaseEarlier;
    let rejectPost;
    const both = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: relationshipsReducer(undefined, {
        type: ACCOUNT_FOLLOW_SUCCESS,
        relationship: { id: '9', following: true },
      }),
      timelines: { 'list:4': timelineRecord(['100', '80']) },
    });
    const pageFor = (primaryId, neighbourId, muting) => ({
      statuses: [compactStatus(primaryId, '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }), compactStatus(neighbourId, '4', { content: '<p>live</p>' })],
      referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
      accounts: [account('8'), account('9'), account('4')],
      relationships: [wireRelationship('9', { following: true, [field]: true, muting })],
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseEarlier = () => resolve({ status: 200, data: pageFor('150', '140', false) });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return new Promise(resolve => {
            releaseLater = () => resolve({ status: 200, data: pageFor('90', '84', true) });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: (path, body) => {
        if (String(path).indexOf('/follow') !== -1) {
          return new Promise((_resolve, reject) => {
            rejectPost = reject;
          });
        }

        return memberPost(path, body || {});
      },
    }));
    both.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    both.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    const saving = both.dispatch(toggleAccountNotification('9', toggleKey));
    releaseLater();
    await settle();

    expect(both.read().getIn(['relationships', '9', field])).toBeUndefined();
    expect(both.read().getIn(['relationships', '__historyTouch', '9', 'fetched', field])).toBeUndefined();
    expect(both.read().getIn(['relationships', '9', 'muting'])).toBe(true);
    rejectPost(new Error('offline'));
    await saving.catch(() => undefined);
    releaseEarlier();
    await settle();

    expect(both.read().getIn(['relationships', '9', field])).toBe(true);
    expect(both.read().getIn(['timelines', 'list:4', 'items']).toArray()).toContain('90');
  });

  it('does not stamp a notification field that a pending toggle keeps', async () => {
    let releaseLater;
    let releaseEarlier;
    const both = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { following: true, notifying: false, notifying_reblogs: false, muting: false })],
      }),
      timelines: { 'list:4': timelineRecord(['100', '80']) },
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseEarlier = () => resolve({
              status: 200,
              data: {
                statuses: [compactStatus('150', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }), compactStatus('140', '4', { content: '<p>live</p>' })],
                referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
                accounts: [account('8'), account('9'), account('4')],
                relationships: [wireRelationship('9', { following: true, notifying: true, notifying_reblogs: true, muting: false })],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return new Promise(resolve => {
            releaseLater = () => resolve({
              status: 200,
              data: {
                statuses: [compactStatus('90', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }), compactStatus('84', '4', { content: '<p>neighbour</p>' })],
                referenced_statuses: [compactStatus('30', '9', { content: '<p>quoted</p>' })],
                accounts: [account('8'), account('9'), account('4')],
                relationships: [wireRelationship('9', { following: true, notifying: true, notifying_reblogs: true, muting: true })],
              },
            });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: memberPost,
    }));
    both.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    both.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    both.dispatch({ type: ACCOUNT_NOTIFICATIONS_REQUEST, id: '9', field: 'notifying' });
    releaseLater();
    await settle();

    expect(both.read().getIn(['relationships', '9', 'notifying'])).toBe(false);
    expect(both.read().getIn(['relationships', '9', 'notifying_reblogs'])).toBe(true);
    expect(both.read().getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(both.read().getIn(['relationships', '__historyTouch', '9', 'fetched', 'notifying'])).toBeUndefined();
    both.dispatch({ type: ACCOUNT_NOTIFICATIONS_FAIL, id: '9', field: 'notifying', error: new Error('offline') });
    releaseEarlier();
    await settle();

    expect(both.read().getIn(['relationships', '9', 'notifying'])).toBe(true);
    expect(both.read().getIn(['relationships', '9', 'notifying_reblogs'])).toBe(true);
    expect(both.read().getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '150', '140', '100']);
    expect(both.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '84', '80']);
  });

  it('drops a late body when the stream clock moves and does not import it from the page', async () => {
    let release;
    const run = harness({
      key: 'list:4',
      items: ['100', '80'],
      permitted: false,
      statuses: {
        30: fromJS(status('30', { account: account('3'), content: '<p>NEW</p>' })),
      },
    });
    const get = jest.fn((path) => {
      if (path !== '/api/v1/timelines/list/4') {
        return Promise.resolve({ status: 200, data: [] });
      }

      return new Promise(resolve => {
        release = () => resolve({
          status: 200,
          data: {
            statuses: [
              compactStatus('90', '9', { content: '<p>OLD primary</p>' }),
              compactStatus('85', '7', { content: '<p>boost</p>', reblog: '30', quote: '31', quote_id: '31' }),
            ],
            referenced_statuses: [
              compactStatus('30', '3', {
                content: '<p>OLD</p>',
                filtered: [{ filter: hideFilter, keyword_matches: ['old'] }],
              }),
              compactStatus('31', '1', { content: '<p>OLD quote</p>' }),
            ],
            accounts: [account('9'), account('7'), account('3'), account('1')],
          },
        });
      });
    });

    api.mockImplementation(() => ({
      get,
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    run.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    noteExternalStatusStream('90');
    noteExternalStatusStream('30');
    noteExternalStatusStream('31');
    release();
    await settle();

    expect(run.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '85', '80']);
    expect(run.read().get('statuses').has('90')).toBe(false);
    expect(run.read().getIn(['statuses', '85', 'reblog'])).toBe('30');
    expect(run.read().getIn(['statuses', '85', 'quote_id'])).toBe('31');
    expect(run.read().getIn(['statuses', '30', 'content'])).toBe('<p>NEW</p>');
    expect(run.read().getIn(['statuses', '30', 'filtered'])).toBeUndefined();
    expect(run.read().get('statuses').has('31')).toBe(false);
  });

  it('does not apply a page after visibility, capability, logout, split replacement, or hard invalidation', async () => {
    const holdPage = () => {
      let release;
      const get = jest.fn((path) => {
        if (path !== '/api/v1/timelines/home') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          release = () => resolve({
            status: 200,
            data: {
              statuses: [compactStatus('90', '9', { content: '<p>late</p>' })],
              accounts: [account('9')],
              relationships: [relationship('9')],
            },
          });
        });
      });

      api.mockImplementation(() => ({
        get,
        post: (_path, body) => Promise.resolve({
          status: 200,
          data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
        }),
      }));

      return { get, take: () => release };
    };

    const home = harness({ key: 'home', items: ['100', '80'], permitted: true });
    let held = holdPage();

    home.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));

    await drain();
    home.replace(state => state.setIn(['settings', 'home', 'shows', 'private'], false));
    held.take()();
    await settle();
    expect(home.read().getIn(['timelines', 'home', 'items']).toArray()).toEqual(['100', '80']);
    expect(home.read().get('accounts').has('9')).toBe(false);
    expect(home.read().get('statuses').has('90')).toBe(false);

    discardExternalFeedSessionForTests();
    const capability = harness({ key: 'home', items: ['100', '80'], permitted: true });
    held = holdPage();
    capability.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    capability.replace(state => state.setIn(['externalFeeds', 'permitted'], false));
    held.take()();
    await settle();
    expect(capability.read().get('statuses').has('90')).toBe(false);

    discardExternalFeedSessionForTests();
    const closed = harness({ key: 'home', items: ['100', '80'], permitted: true });
    held = holdPage();
    const closedToken = closed.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));

    await drain();
    closed.dispatch(closeExternalFeedView('home', closedToken));
    held.take()();
    await settle();
    expect(closed.read().get('statuses').has('90')).toBe(false);
    expect(closed.read().getIn(['timelines', 'home', 'items']).toArray()).toEqual(['100', '80']);

    discardExternalFeedSessionForTests();
    const invalidated = harness({ key: 'home', items: ['100', '80'], permitted: true });
    held = holdPage();
    invalidated.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    invalidated.dispatch(invalidateExternalFeedView('home'));
    held.take()();
    await settle();
    expect(invalidated.read().get('statuses').has('90')).toBe(false);

    discardExternalFeedSessionForTests();
    const split = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      timelines: {
        'home:past': timelineRecord(['80', '40']),
        'home:other': timelineRecord(['20', '10']),
      },
    });

    split.replace(state => state.setIn(['timelines', 'home', 'splitTimelineId'], 'home:past'));
    let splitRelease;
    const get = jest.fn((path, config) => {
      const maxId = config && config.params && config.params.max_id;

      if (path === '/api/v1/timelines/home' && maxId === '80') {
        return new Promise(resolve => {
          splitRelease = () => resolve({
            status: 200,
            data: {
              statuses: [compactStatus('60', '6')],
              accounts: [account('6')],
            },
          });
        });
      }

      return Promise.resolve({ status: 200, data: [] });
    });

    api.mockImplementation(() => ({
      get,
      post: (_path, body) => Promise.resolve({
        status: 200,
        data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
      }),
    }));
    split.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    expect(splitRelease).toEqual(expect.any(Function));
    split.replace(state => state.setIn(['timelines', 'home', 'splitTimelineId'], 'home:other'));
    splitRelease();
    await settle();
    expect(split.read().getIn(['timelines', 'home:past', 'items']).toArray()).toEqual(['80', '40']);
    expect(split.read().getIn(['timelines', 'home:other', 'items']).toArray()).toEqual(['20', '10']);
    expect(split.read().getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '100']);
    expect(split.read().get('statuses').has('60')).toBe(false);
  });

  it('keeps coverage unchanged for 206, 429, 500, an axios reject, and a malformed envelope', async () => {
    const respond = async (factory) => {
      discardExternalFeedSessionForTests();
      const run = harness({ key: 'list:4', items: ['100', '80'], permitted: false });
      let calls = 0;
      const get = jest.fn((path) => {
        if (path !== '/api/v1/timelines/list/4') {
          return Promise.resolve({ status: 200, data: [] });
        }

        calls += 1;
        return factory(calls);
      });

      api.mockImplementation(() => ({
        get,
        post: (_path, body) => Promise.resolve({
          status: 200,
          data: { outcome: 'complete', results: (body.ids || []).map(id => ({ id, outcome: 'member' })) },
        }),
      }));
      const token = run.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));

      await settle();

      return {
        run,
        get,
        token,
        settledPasses: (externalFeedSession.snapshot('list:4', token, {}) || {}).settledPasses,
        calls: () => historyCalls(get, '/api/v1/timelines/list/4').length,
      };
    };

    const payload = {
      statuses: [compactStatus('90', '9')],
      accounts: [account('9')],
      relationships: [relationship('9', { following: false })],
    };
    const partial = await respond((calls) => {
      if (calls === 1) {
        return Promise.resolve({ status: 206, data: payload });
      }

      return Promise.resolve({ status: 200, data: { statuses: [compactStatus('90', '9', { content: '<p>later</p>' })], accounts: [account('9')] } });
    });

    expect(partial.run.read().getIn(['statuses', '90', 'content'])).toBe('<p>later</p>');
    expect(partial.run.read().getIn(['relationships', '9', 'following'])).not.toBe(false);
    expect(partial.calls()).toBe(2);
    expect(paramsOf(partial.get.mock.calls.filter(call => call[0] === '/api/v1/timelines/list/4')[1]).max_id).toBe('100');

    const limited = await respond((calls) => {
      if (calls === 1) {
        return Promise.resolve({ status: 429, data: payload });
      }

      return Promise.resolve({ status: 200, data: [] });
    });

    expect(limited.run.read().get('statuses').has('90')).toBe(false);
    expect(limited.run.read().get('accounts').has('9')).toBe(false);
    expect(limited.calls()).toBe(2);

    const rejected = await respond((calls) => {
      if (calls === 1) {
        return Promise.reject({ response: { status: 429 } });
      }

      return Promise.resolve({ status: 200, data: [status('90', { account: account('9') })] });
    });

    expect(rejected.run.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '80']);
    expect(rejected.calls()).toBe(2);

    const server = await respond(() => Promise.resolve({ status: 500, data: payload }));

    expect(server.run.read().get('statuses').has('90')).toBe(false);
    expect(server.calls()).toBe(1);
    expect(server.settledPasses).toBe(0);

    const axios = await respond(() => Promise.reject({ response: { status: 500 } }));

    expect(axios.run.read().get('statuses').has('90')).toBe(false);
    expect(axios.calls()).toBe(1);
    expect(axios.settledPasses).toBe(0);

    const malformed = await respond(() => Promise.resolve({
      status: 200,
      data: { statuses: [compactStatus('90', '9')], referenced_statuses: { id: '70' } },
    }));

    expect(malformed.run.read().get('statuses').has('90')).toBe(false);
    expect(malformed.calls()).toBe(1);
    expect(malformed.settledPasses).toBe(0);

    const emptyArray = await respond(() => Promise.resolve({ status: 200, data: [] }));
    const emptyCompact = await respond(() => Promise.resolve({
      status: 200,
      data: { statuses: [], accounts: [account('9')], relationships: [relationship('9')] },
    }));

    expect(emptyArray.run.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '80']);
    expect(emptyCompact.run.read().getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '80']);
    expect(emptyCompact.run.read().get('accounts').has('9')).toBe(false);
    expect(emptyArray.calls()).toBe(1);
    expect(emptyCompact.calls()).toBe(1);
    expect(emptyArray.settledPasses).toBe(1);
    expect(emptyCompact.settledPasses).toBe(1);
  });

  it('records the same fixture once as an embedded array and once as compact', async () => {
    const compact = richCompactPage();
    const embedded = richArrayPage();
    const repeatedOriginal = compactStatus('500', '3', { content: `<p>${'boosted body '.repeat(80)}</p>` });
    const repeatedPrimaries = [];

    for (let index = 0; index < 40; index += 1) {
      const id = String(2000 - index);

      if (index % 2 === 0) {
        repeatedPrimaries.push(compactStatus(id, '2', { content: '<p>boost</p>', reblog: '500' }));
      } else {
        repeatedPrimaries.push(compactStatus(id, '2', { content: `<p>${'hello timeline '.repeat(12)}</p>` }));
      }
    }

    const repeatedCompact = {
      statuses: repeatedPrimaries,
      referenced_statuses: [repeatedOriginal],
      accounts: [account('2'), account('3')],
      relationships: [relationship('2'), relationship('3')],
    };
    const repeatedEmbedded = repeatedPrimaries.map(row => {
      const copy = { ...row, account: account('2') };

      if (copy.reblog === '500') {
        copy.reblog = { ...repeatedOriginal, account: account('3') };
      }

      return copy;
    });
    const bytes = (value) => {
      const json = JSON.stringify(value);

      return { json: json.length, gzip: zlib.gzipSync(Buffer.from(json)).length };
    };
    const richCompactBytes = bytes(compact);
    const richEmbeddedBytes = bytes(embedded);
    const repeatedCompactBytes = bytes(repeatedCompact);
    const repeatedEmbeddedBytes = bytes(repeatedEmbedded);

    const run = async (data) => {
      discardExternalFeedSessionForTests();
      const box = harness({ key: 'list:4', items: [], permitted: false });
      const { get, post } = mockApi((path, config) => {
        if (path !== '/api/v1/timelines/list/4') {
          return { status: 200, data: [] };
        }

        if (config && config.params && config.params.max_id) {
          return { status: 200, data: [] };
        }

        return { status: 200, data };
      });

      box.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
      await settle();

      return {
        requests: historyCalls(get, '/api/v1/timelines/list/4').length,
        membership: post.mock.calls.length,
        imported: importedStatusIds(box.actions).length,
        stored: box.read().get('statuses').size,
        items: box.read().getIn(['timelines', 'list:4', 'items']).size,
      };
    };

    const before = await run(embedded);
    const after = await run(compact);
    const measurement = {
      note: 'Local fixtures only. Not a production traffic reduction. The rich page has unique accounts, so the compact envelope can be larger because it adds relationships. The repeated page is 40 primaries, two accounts, and one boosted body embedded 20 times in the array form.',
      rich: {
        primaries: compact.statuses.length,
        referenced: compact.referenced_statuses.length,
        embeddedAccountCopies: JSON.stringify(embedded).split('"acct":').length - 1,
        compactAccounts: compact.accounts.length,
        embedded: richEmbeddedBytes,
        compact: richCompactBytes,
        before,
        after,
      },
      repeated: {
        primaries: 40,
        boosts: 20,
        embedded: repeatedEmbeddedBytes,
        compact: repeatedCompactBytes,
      },
    };

    expect(after.requests).toBe(before.requests);
    expect(after.membership).toBe(before.membership);
    expect(after.stored).toBe(before.stored);
    expect(after.items).toBe(before.items);
    expect(after.imported).toBe(before.stored);
    expect(before.imported).toBe(after.imported);
    expect(measurement.repeated.compact.json).toBeLessThan(measurement.repeated.embedded.json);
    expect(measurement.repeated.compact.gzip).toBeLessThan(measurement.repeated.embedded.gzip);
  });

  const quoteAttachment = {
    id: 'm30',
    type: 'image',
    url: 'https://example.test/q.jpg',
    preview_url: 'https://example.test/q.jpg',
    description: 'quote',
  };

  const quotedStatus = () => compactStatus('30', '9', {
    content: '<p>quoted</p>',
    media_attachments: [quoteAttachment],
  });

  it('T1: keeps a mute when a non-history update restores it, then accepts a history started after that update', async () => {
    let releaseHome;
    let releaseList;
    let releaseRecovery;
    const both = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { muting: true, following: true })],
      }),
      timelines: {
        'list:4': timelineRecord(['100', '80']),
        'list:5': timelineRecord(['300', '200']),
      },
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseHome = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('150', '9', { content: '<p>author</p>' }),
                  compactStatus('140', '4', { content: '<p>live</p>' }),
                ],
                accounts: [account('9'), account('4')],
                relationships: [wireRelationship('9', { muting: false, following: true })],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return new Promise(resolve => {
            releaseList = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('90', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                  compactStatus('86', '7', { content: '<p>boost</p>', reblog: '110' }),
                  compactStatus('85', '9', { content: '<p>direct</p>' }),
                  compactStatus('84', '4', { content: '<p>neighbour</p>' }),
                ],
                referenced_statuses: [
                  quotedStatus(),
                  compactStatus('110', '9', { content: '<p>original</p>' }),
                ],
                accounts: [account('8'), account('7'), account('9'), account('4')],
                relationships: [wireRelationship('9', { muting: false, following: true, note: '' })],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/5') {
          return new Promise(resolve => {
            releaseRecovery = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('250', '8', { content: '<p>parent</p>', quote: '31', quote_id: '31' }),
                  compactStatus('240', '9', { content: '<p>after</p>' }),
                  compactStatus('220', '4', { content: '<p>neighbour</p>' }),
                ],
                referenced_statuses: [compactStatus('31', '9', {
                  content: '<p>later quote</p>',
                  media_attachments: [quoteAttachment],
                })],
                accounts: [account('8'), account('9'), account('4')],
                relationships: [wireRelationship('9', { muting: false, following: true, note: 'kept' })],
              },
            });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: memberPost,
    }));
    both.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    both.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    releaseHome();
    await settle();
    const adopted = both.read();
    const followingStamp = adopted.getIn(['relationships', '__historyTouch', '9', 'fetched', 'following']);
    const blockedByStamp = adopted.getIn(['relationships', '__historyTouch', '9', 'fetched', 'blocked_by']);

    expect(adopted.getIn(['relationships', '9', 'muting'])).toBe(false);
    expect(adopted.getIn(['relationships', '__historyTouch', '9', 'fetched', 'muting'])).toBeGreaterThan(0);
    expect(adopted.getIn(['relationships', '__historyTouch', '9', 'fields', 'muting'])).toBeUndefined();
    expect(followingStamp).toBeGreaterThan(0);
    expect(blockedByStamp).toBeGreaterThan(0);
    expect(adopted.getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '150', '140', '100']);
    both.dispatch({
      type: ACCOUNT_NOTE_SUBMIT_SUCCESS,
      relationship: wireRelationship('9', { muting: true, following: true, note: 'kept' }),
    });
    const restored = both.read();

    expect(restored.getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(restored.getIn(['relationships', '9', 'note'])).toBe('kept');
    expect(restored.getIn(['relationships', '__historyTouch', '9', 'fetched', 'muting'])).toBeUndefined();
    expect(restored.getIn(['relationships', '__historyTouch', '9', 'fetched', 'following'])).toBe(followingStamp);
    expect(restored.getIn(['relationships', '__historyTouch', '9', 'fetched', 'blocked_by'])).toBe(blockedByStamp);
    expect(restored.getIn(['relationships', '__historyTouch', '9', 'fields', 'following'])).toBeUndefined();
    expect(restored.getIn(['relationships', '__historyTouch', '9', 'fields', 'blocked_by'])).toBeUndefined();
    releaseList();
    await settle();
    const held = both.read();
    const heldQuote = shownStatus(held, '90');

    expect(held.getIn(['relationships', '9', 'muting'])).toBe(true);
    expect(held.getIn(['relationships', '9', 'following'])).toBe(true);
    expect(held.getIn(['relationships', '9', 'note'])).toBe('kept');
    expect(held.getIn(['relationships', '__historyTouch', '9', 'fetched', 'muting'])).toBeUndefined();
    expect(restored.getIn(['relationships', '__historyTouch', '9', 'fields', 'muting'])).toBeGreaterThan(0);
    expect(held.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '84', '80']);
    expect(held.getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '150', '140', '100']);
    expect(heldQuote.getIn(['quote', 'id'])).toBe('30');
    expect(heldQuote.getIn(['quote', 'content'])).toBe('<p>quoted</p>');
    expect(heldQuote.getIn(['quote', 'media_attachments', 0, 'id'])).toBe('m30');
    expect(quoteMasked(held, heldQuote)).toBe(true);
    both.dispatch(openExternalFeedView('list:5', { targets: [{ type: 'list', id: '5' }] }));
    await drain();
    releaseRecovery();
    await settle();
    const recovered = both.read();

    expect(recovered.getIn(['relationships', '9', 'muting'])).toBe(false);
    expect(recovered.getIn(['relationships', '__historyTouch', '9', 'fetched', 'muting'])).toBeGreaterThan(0);
    expect(recovered.getIn(['relationships', '9', 'following'])).toBe(true);
    expect(recovered.getIn(['timelines', 'list:5', 'items']).toArray()).toEqual(['300', '250', '240', '220', '200']);
    expect(recovered.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '84', '80']);
    expect(shownStatus(recovered, '250').getIn(['quote', 'content'])).toBe('<p>later quote</p>');
    expect(shownStatus(recovered, '250').getIn(['quote', 'media_attachments', 0, 'id'])).toBe('m30');
    expect(quoteMasked(recovered, shownStatus(recovered, '250'))).toBe(false);

    const plain = relationshipsReducer(undefined, {
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('4', { muting: true }), wireRelationship('8')],
    });

    expect(plain.get('__historyTouch')).toBeUndefined();
  });

  it('does not stamp a provisional false while blocking or start a competing POST', () => {
    const pending = harness({
      key: 'home', items: [],
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { blocking: false })],
      }),
    });
    const post = jest.fn();

    api.mockImplementation(() => ({ post }));
    pending.dispatch({ type: ACCOUNT_BLOCK_REQUEST, id: '9' });
    pending.dispatch({
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('9', { blocking: false })],
      historyRequest: 4,
      historyFields: { '9': ['blocking'] },
    });
    expect(pending.read().getIn(['relationships', '__historyTouch', '9', 'fetched', 'blocking'])).toBeUndefined();
    pending.dispatch(blockAccount('9'));
    pending.dispatch(unblockAccount('9'));
    expect(post).not.toHaveBeenCalled();
  });

  it.each([true, false])('serializes an unblock after the pending block settles (success: %s)', async success => {
    const pending = harness({ key: 'home', items: [] });
    let finish;
    const post = jest.fn()
      .mockImplementationOnce(() => new Promise((resolve, reject) => {
        finish = () => success ? resolve({ data: wireRelationship('9', { blocking: true }) }) : reject(new Error('offline'));
      }))
      .mockResolvedValueOnce({ data: wireRelationship('9', { blocking: false }) });

    api.mockImplementation(() => ({ post }));
    pending.dispatch(blockAccount('9'));
    pending.dispatch({
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('9', { blocking: true })],
      historyRequest: 9,
      historyFields: { '9': ['blocking'] },
    });
    pending.dispatch(unblockAccount('9'));
    pending.dispatch(unblockAccount('9'));
    expect(post.mock.calls).toEqual([['/api/v1/accounts/9/block']]);
    finish();
    await drain();
    expect(post.mock.calls).toEqual([['/api/v1/accounts/9/block'], ['/api/v1/accounts/9/unblock']]);
    expect(pending.read().getIn(['relationships', '9', 'blocking'])).toBe(false);
    expect(pending.read().getIn(['relationships', '__historyTouch', '9', 'pending', 'blocking'])).toBe(0);
    expect(pending.read().getIn(['relationships', '__historyTouch', '9', 'queuedBlockIntent'])).toBeUndefined();
  });

  it('T2: does not let an earlier history true replace a later history false during a pending block', async () => {
    let releaseHome;
    let releaseList;
    const both = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { blocking: true })],
      }),
      timelines: { 'list:4': timelineRecord(['100', '80']) },
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseHome = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('155', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                  compactStatus('150', '9', { content: '<p>direct</p>' }),
                  compactStatus('140', '4', { content: '<p>live</p>' }),
                ],
                referenced_statuses: [quotedStatus()],
                accounts: [account('8'), account('9'), account('4')],
                relationships: [wireRelationship('9', { blocking: true })],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return new Promise(resolve => {
            releaseList = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('90', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                  compactStatus('86', '7', { content: '<p>boost</p>', reblog: '110' }),
                  compactStatus('85', '9', { content: '<p>direct</p>' }),
                  compactStatus('84', '4', { content: '<p>neighbour</p>' }),
                ],
                referenced_statuses: [
                  quotedStatus(),
                  compactStatus('110', '9', { content: '<p>original</p>' }),
                ],
                accounts: [account('8'), account('7'), account('9'), account('4')],
                relationships: [wireRelationship('9', { blocking: false })],
              },
            });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: memberPost,
    }));
    both.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    both.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    releaseList();
    await settle();
    const listStamp = both.read().getIn(['relationships', '__historyTouch', '9', 'fetched', 'blocking']);
    const listed = both.read();
    const listedQuote = shownStatus(listed, '90');

    expect(listed.getIn(['relationships', '9', 'blocking'])).toBe(false);
    expect(listStamp).toBeGreaterThan(0);
    expect(listed.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '86', '85', '84', '80']);
    expect(listedQuote.getIn(['quote', 'content'])).toBe('<p>quoted</p>');
    expect(listedQuote.getIn(['quote', 'media_attachments', 0, 'id'])).toBe('m30');
    expect(quoteMasked(listed, listedQuote)).toBe(false);
    both.dispatch({ type: ACCOUNT_BLOCK_REQUEST, id: '9' });
    releaseHome();
    await settle();
    both.dispatch({ type: ACCOUNT_BLOCK_FAIL, id: '9', error: new Error('offline') });
    const failed = both.read();
    const homeQuote = shownStatus(failed, '155');

    expect(failed.getIn(['relationships', '9', 'blocking'])).toBe(false);
    expect(failed.getIn(['relationships', '__historyTouch', '9', 'fetched', 'blocking'])).toBe(listStamp);
    expect(failed.getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '155', '150', '140', '100']);
    expect(failed.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '86', '85', '84', '80']);
    expect(homeQuote.getIn(['quote', 'content'])).toBe('<p>quoted</p>');
    expect(homeQuote.getIn(['quote', 'media_attachments', 0, 'id'])).toBe('m30');
    expect(quoteMasked(failed, homeQuote)).toBe(false);
    expect(quoteMasked(failed, shownStatus(failed, '90'))).toBe(false);
  });

  it('T3: keeps a note saved after a plain fetch from an older history, then accepts a later history', async () => {
    let releaseHome;
    let releaseList;
    const both = harness({
      key: 'home',
      items: ['200', '100'],
      permitted: true,
      timelines: { 'list:4': timelineRecord(['100', '80']) },
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path === '/api/v1/timelines/home') {
          return new Promise(resolve => {
            releaseHome = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('155', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                  compactStatus('140', '4', { content: '<p>live</p>' }),
                ],
                referenced_statuses: [quotedStatus()],
                accounts: [account('8'), account('9'), account('4')],
                relationships: [wireRelationship('9', { note: '', following: true })],
              },
            });
          });
        }

        if (path === '/api/v1/timelines/list/4') {
          return new Promise(resolve => {
            releaseList = () => resolve({
              status: 200,
              data: {
                statuses: [
                  compactStatus('90', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                  compactStatus('84', '4', { content: '<p>neighbour</p>' }),
                ],
                referenced_statuses: [quotedStatus()],
                accounts: [account('8'), account('9'), account('4')],
                relationships: [wireRelationship('9', { note: 'later', following: true })],
              },
            });
          });
        }

        return Promise.resolve({ status: 200, data: [] });
      },
      post: memberPost,
    }));
    both.dispatch(openExternalFeedView('home', { targets: [{ type: 'home' }] }));
    await drain();
    both.dispatch({
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('9', { note: '', following: true }), wireRelationship('4', { following: true })],
    });
    expect(both.read().getIn(['relationships', '__historyTouch'])).toBeUndefined();
    expect(both.read().getIn(['relationships', '9', 'note'])).toBe('');
    expect(both.read().getIn(['relationships', '4', 'following'])).toBe(true);
    both.dispatch({
      type: ACCOUNT_NOTE_SUBMIT_SUCCESS,
      relationship: wireRelationship('9', { note: 'kept', following: true }),
    });
    const saved = both.read();

    expect(saved.getIn(['relationships', '9', 'note'])).toBe('kept');
    releaseHome();
    await settle();
    const held = both.read();
    const heldQuote = shownStatus(held, '155');

    expect(held.getIn(['relationships', '9', 'note'])).toBe('kept');
    expect(held.getIn(['relationships', '9', 'following'])).toBe(true);
    expect(saved.getIn(['relationships', '__historyTouch', '9', 'fields', 'note'])).toBeGreaterThan(0);
    expect(held.getIn(['relationships', '__historyTouch', '9', 'fetched', 'note'])).toBeUndefined();
    expect(held.getIn(['relationships', '__historyTouch', '4'])).toBeUndefined();
    expect(held.getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '155', '140', '100']);
    expect(heldQuote.getIn(['quote', 'content'])).toBe('<p>quoted</p>');
    expect(heldQuote.getIn(['quote', 'media_attachments', 0, 'id'])).toBe('m30');
    expect(quoteMasked(held, heldQuote)).toBe(false);
    both.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    releaseList();
    await settle();
    const later = both.read();

    expect(later.getIn(['relationships', '9', 'note'])).toBe('later');
    expect(later.getIn(['relationships', '__historyTouch', '9', 'fetched', 'note'])).toBeGreaterThan(0);
    expect(later.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['100', '90', '84', '80']);
    expect(later.getIn(['timelines', 'home', 'items']).toArray()).toEqual(['200', '155', '140', '100']);
    expect(quoteMasked(later, shownStatus(later, '90'))).toBe(false);
    expect(later.getIn(['relationships', '__historyTouch', '4'])).toBeUndefined();
  });

  it('T4: keeps a confirmed pending block when another success replaces the row', async () => {
    let release;
    const pending = harness({
      key: 'list:4',
      items: ['200', '100'],
      permitted: false,
      timelines: { home: timelineRecord(['320', '310', '300']) },
      statuses: {
        '320': fromJS({ id: '320', account: '9' }),
        '310': fromJS({ id: '310', account: '7', reblog: '320' }),
        '300': fromJS({ id: '300', account: '4' }),
      },
      relationships: relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { blocking: false, note: '' })],
      }),
    });

    api.mockImplementation(() => ({
      get: (path) => {
        if (path !== '/api/v1/timelines/list/4') {
          return Promise.resolve({ status: 200, data: [] });
        }

        return new Promise(resolve => {
          release = () => resolve({
            status: 200,
            data: {
              statuses: [
                compactStatus('150', '8', { content: '<p>parent</p>', quote: '30', quote_id: '30' }),
                compactStatus('140', '4', { content: '<p>neighbour</p>' }),
                compactStatus('130', '9', { content: '<p>direct</p>' }),
                compactStatus('120', '7', { content: '<p>boost</p>', reblog: '110' }),
              ],
              referenced_statuses: [
                quotedStatus(),
                compactStatus('110', '9', { content: '<p>original</p>' }),
              ],
              accounts: [account('8'), account('4'), account('9'), account('7')],
              relationships: [wireRelationship('9', { blocking: true, note: '' })],
            },
          });
        });
      },
      post: memberPost,
    }));
    pending.dispatch(openExternalFeedView('list:4', { targets: [{ type: 'list', id: '4' }] }));
    await drain();
    pending.dispatch({ type: ACCOUNT_BLOCK_REQUEST, id: '9' });
    release();
    await settle();
    const confirmed = pending.read();
    const blockStamp = confirmed.getIn(['relationships', '__historyTouch', '9', 'fetched', 'blocking']);
    expect(confirmed.getIn(['timelines', 'home', 'items']).toArray()).toEqual(['300']);
    const confirmedQuote = shownStatus(confirmed, '150');

    expect(confirmed.getIn(['relationships', '9', 'blocking'])).toBe(true);
    expect(blockStamp).toBeGreaterThan(0);
    expect(confirmed.getIn(['relationships', '__historyTouch', '9', 'fields', 'blocking'])).toBeUndefined();
    expect(confirmed.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['200', '150', '140', '100']);
    expect(confirmedQuote.getIn(['quote', 'content'])).toBe('<p>quoted</p>');
    expect(confirmedQuote.getIn(['quote', 'media_attachments', 0, 'id'])).toBe('m30');
    expect(quoteMasked(confirmed, confirmedQuote)).toBe(true);
    pending.dispatch({
      type: ACCOUNT_NOTE_SUBMIT_SUCCESS,
      relationship: wireRelationship('9', { blocking: false, note: 'kept', muting: false }),
    });
    const noted = pending.read();

    expect(noted.getIn(['relationships', '9', 'blocking'])).toBe(true);
    expect(noted.getIn(['relationships', '9', 'note'])).toBe('kept');
    expect(noted.getIn(['relationships', '__historyTouch', '9', 'fetched', 'blocking'])).toBe(blockStamp);
    expect(noted.getIn(['relationships', '__historyTouch', '9', 'fields', 'blocking'])).toBeUndefined();
    expect(noted.getIn(['relationships', '__historyTouch', '9', 'pending', 'blocking'])).toBe(1);
    pending.dispatch({ type: ACCOUNT_BLOCK_FAIL, id: '9', error: new Error('offline') });
    pending.dispatch({
      type: ACCOUNT_NOTE_SUBMIT_SUCCESS,
      relationship: wireRelationship('9', { blocking: false, note: 'later note' }),
    });
    const failed = pending.read();

    expect(failed.getIn(['relationships', '9', 'blocking'])).toBe(true);
    expect(failed.getIn(['relationships', '9', 'note'])).toBe('later note');
    expect(failed.getIn(['relationships', '__historyTouch', '9', 'fetched', 'blocking'])).toBe(blockStamp);
    expect(failed.getIn(['relationships', '__historyTouch', '9', 'pending', 'blocking'])).toBe(0);
    expect(failed.getIn(['timelines', 'list:4', 'items']).toArray()).toEqual(['200', '150', '140', '100']);
    expect(quoteMasked(failed, shownStatus(failed, '150'))).toBe(true);
    expect(shownStatus(failed, '150').getIn(['quote', 'media_attachments', 0, 'id'])).toBe('m30');

    const blockingFalse = wireRelationship('9', { blocking: false });
    const replacements = [
      { type: ACCOUNT_MUTE_SUCCESS, relationship: wireRelationship('9', { blocking: false, muting: true }), field: 'muting', expected: true },
      { type: ACCOUNT_UNMUTE_SUCCESS, relationship: wireRelationship('9', { blocking: false, muting: false }), field: 'muting', expected: false },
      { type: ACCOUNT_FOLLOW_SUCCESS, relationship: wireRelationship('9', { blocking: false, following: true }), field: 'following', expected: true },
      { type: ACCOUNT_UNFOLLOW_SUCCESS, relationship: wireRelationship('9', { blocking: false, following: false }), field: 'following', expected: false },
      { type: ACCOUNT_SUBSCRIBE_SUCCESS, relationship: wireRelationship('9', { blocking: false, account_subscribing: { 5: { reblogs: true } } }), field: ['subscribing', '5', 'reblogs'], expected: true },
      { type: ACCOUNT_UNSUBSCRIBE_SUCCESS, relationship: wireRelationship('9', { blocking: false, account_subscribing: {} }), field: 'subscribing', expected: ImmutableMap() },
      { type: ACCOUNT_NOTIFICATIONS_SUCCESS, id: '9', fieldName: 'notifying', relationship: wireRelationship('9', { blocking: false, notifying: true }), field: 'notifying', expected: true },
      { type: ACCOUNT_PIN_SUCCESS, relationship: wireRelationship('9', { blocking: false, endorsed: true }), field: 'endorsed', expected: true },
      { type: ACCOUNT_UNPIN_SUCCESS, relationship: wireRelationship('9', { blocking: false, endorsed: false }), field: 'endorsed', expected: false },
      { type: ACCOUNT_NOTE_SUBMIT_SUCCESS, relationship: wireRelationship('9', { blocking: false, note: 'kept' }), field: 'note', expected: 'kept' },
    ];

    replacements.forEach(entry => {
      let state = relationshipsReducer(undefined, {
        type: RELATIONSHIPS_FETCH_SUCCESS,
        relationships: [wireRelationship('9', { blocking: true })],
        historyRequest: 1,
        historyFields: { 9: ['blocking'] },
      });

      state = relationshipsReducer(state, { type: ACCOUNT_BLOCK_REQUEST, id: '9' });
      const stamp = state.getIn(['__historyTouch', '9', 'fetched', 'blocking']);

      state = relationshipsReducer(state, {
        type: entry.type,
        id: entry.id,
        field: entry.fieldName,
        relationship: entry.relationship,
      });
      const value = Array.isArray(entry.field) ? state.getIn(['9'].concat(entry.field)) : state.getIn(['9', entry.field]);

      expect({ type: entry.type, blocking: state.getIn(['9', 'blocking']), stamp: state.getIn(['__historyTouch', '9', 'fetched', 'blocking']), value }).toEqual({
        type: entry.type,
        blocking: true,
        stamp,
        value: entry.expected,
      });
      state = relationshipsReducer(state, { type: ACCOUNT_BLOCK_FAIL, id: '9', error: new Error('offline') });
      expect({ type: entry.type, blocking: state.getIn(['9', 'blocking']) }).toEqual({ type: entry.type, blocking: true });
    });

    let unblocked = relationshipsReducer(undefined, {
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('9', { blocking: true })],
      historyRequest: 1,
      historyFields: { 9: ['blocking'] },
    });

    unblocked = relationshipsReducer(unblocked, { type: ACCOUNT_BLOCK_REQUEST, id: '9' });
    unblocked = relationshipsReducer(unblocked, { type: ACCOUNT_BLOCK_SUCCESS, relationship: blockingFalse });
    expect(unblocked.getIn(['9', 'blocking'])).toBe(false);
    unblocked = relationshipsReducer(undefined, {
      type: RELATIONSHIPS_FETCH_SUCCESS,
      relationships: [wireRelationship('9', { blocking: true })],
    });
    unblocked = relationshipsReducer(unblocked, { type: ACCOUNT_UNBLOCK_SUCCESS, relationship: blockingFalse });
    expect(unblocked.getIn(['9', 'blocking'])).toBe(false);
  });
});
