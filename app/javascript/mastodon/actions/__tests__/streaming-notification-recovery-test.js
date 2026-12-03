import { Map as ImmutableMap, fromJS } from 'immutable';
import { applyMiddleware, createStore } from 'redux';
import { combineReducers } from 'redux-immutable';
import thunk from 'redux-thunk';

jest.mock('@gamestdio/websocket', () => {
  const clients = [];

  function WebSocketClient(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = 0;
    this.sent = [];
    this.listeners = {};
    this.closed = false;
    clients.push(this);
  }

  WebSocketClient.CONNECTING = 0;
  WebSocketClient.OPEN = 1;
  WebSocketClient.CLOSING = 2;
  WebSocketClient.CLOSED = 3;
  WebSocketClient.clients = clients;
  WebSocketClient.prototype.send = function send(data) {
    this.sent.push(JSON.parse(data));
  };
  WebSocketClient.prototype.close = function close() {
    this.closed = true;
    this.readyState = WebSocketClient.CLOSED;
  };
  ['onopen', 'onmessage', 'onclose', 'onreconnect'].forEach((name) => {
    Object.defineProperty(WebSocketClient.prototype, name, {
      configurable: true,
      enumerable: true,
      get() {
        return this.listeners[name];
      },
      set(fn) {
        this.listeners[name] = fn;
      },
    });
  });

  return { __esModule: true, default: WebSocketClient };
});

jest.mock('mastodon/initial_state_data', () => ({
  meta: {
    me: '1',
    access_token: 'token',
    emoji_mute_enabled_known: true,
    emoji_mute_enabled: false,
    emoji_mute_enabled_explicit: true,
  },
}));

jest.mock('mastodon/locales', () => ({
  getLocale: () => ({ messages: {} }),
}));

jest.mock('mastodon/api', () => ({
  __esModule: true,
  default: () => ({ get: (...args) => mockGet(...args) }),
  getLinks: () => ({ refs: [] }),
}));

jest.mock('../markers', () => ({
  submitMarkers: () => ({ type: 'MARKERS' }),
}));

jest.mock('../filters', () => ({
  scheduleFiltersRefresh: () => ({ type: 'FILTERS_REFRESH' }),
}));

jest.mock('../../filter_reconciliation/scheduler', () => ({
  retryFilterReconciliation: () => ({ type: 'FILTER_RETRY' }),
}));

jest.mock('../external_boosts', () => ({
  receiveExternalLinkBoostChanged: () => ({ type: 'EXTERNAL_BOOST' }),
  reconcileHeldExternalBoosts: () => ({ type: 'RECONCILE_BOOSTS' }),
}));

jest.mock('../external_feeds', () => ({
  bindExternalFeedVisibility: () => ({ type: 'BIND_EXTERNAL' }),
  noteExternalStatusStream: jest.fn(),
  receiveExternalFeedChanged: () => ({ type: 'EXTERNAL_FEED' }),
  reconcileExternalFeedView: () => ({ type: 'RECONCILE_VIEW' }),
  reconcileOpenExternalViews: () => ({ type: 'RECONCILE_OPEN' }),
  refreshExternalFeedCapability: () => ({ type: 'CAPABILITY' }),
  resumeExternalFeedViews: () => ({ type: 'RESUME_FEEDS' }),
}));

const mockGet = jest.fn();
const EMOJI_MUTES = '/api/v1/fedibird/emoji_mutes';
const PREFERENCE = '/api/v1/fedibird/emoji_mute_preference';
const NOTIFICATIONS = '/api/v1/notifications';
const UNREAD = '/api/v1/notifications/unread_count';
const ANNOUNCEMENTS = '/api/v1/announcements';
const HOME = '/api/v1/timelines/home';

const preference = (enabled) => ({
  enabled,
  explicit: true,
  known: true,
  preference_revision: enabled ? '2' : '1',
});

const emojiDocument = {
  revision: '2',
  enabled: true,
  explicit: true,
  emoji_mutes: [],
};

const flush = async () => {
  for (let index = 0; index < 30; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
};

describe('reconnect notification recovery with emoji mute', () => {
  let routes;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    routes = {};
    mockGet.mockImplementation((path) => {
      const route = routes[path] || { data: [] };

      if (route.pending) {
        return route.pending;
      }

      if (route.error) {
        return Promise.reject(route.error);
      }

      return Promise.resolve({ data: route.data });
    });
    const WebSocketClient = require('@gamestdio/websocket').default;

    WebSocketClient.clients.length = 0;
    jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.useFakeTimers('modern');
  });

  afterEach(() => {
    jest.useRealTimers();
    Math.random.mockRestore();
  });

  const load = () => {
    const IntlMessageFormat = require('intl-messageformat');
    const IntlRelativeFormat = require('intl-relativeformat');

    [IntlMessageFormat, IntlRelativeFormat].forEach(Formatter => {
      if (!Formatter.__localeData__) {
        Formatter.__localeData__ = Object.create(null);
      }

      if (typeof Formatter.__addLocaleData !== 'function') {
        Formatter.__addLocaleData = () => {};
      }
    });

    const timelines = require('../../reducers/timelines').default;
    const notifications = require('../../reducers/notifications').default;
    const streaming = require('../streaming');
    const emoji = require('../../features/emoji/emoji_mute_store');
    const availability = require('../../features/emoji/emoji_mute_availability');
    const WebSocketClient = require('@gamestdio/websocket').default;

    emoji.resetEmojiMuteStoreForTests();

    return { timelines, notifications, WebSocketClient, emoji, availability, ...streaming };
  };

  const harness = () => {
    const loaded = load();
    const reducer = combineReducers({
      timelines: loaded.timelines,
      notifications: loaded.notifications,
      meta: (state = ImmutableMap()) => state,
      settings: (state = ImmutableMap()) => state,
      relationships: (state = ImmutableMap()) => state,
      statuses: (state = ImmutableMap()) => state,
      emojiMutes: (state = ImmutableMap()) => state,
    });
    let state = reducer(undefined, { type: '@@INIT' });

    state = state
      .set('meta', fromJS({
        streaming_api_base_url: 'ws://example.test',
        access_token: 'token',
        locale: 'en',
      }))
      .set('relationships', ImmutableMap())
      .set('statuses', ImmutableMap())
      .mergeIn(['timelines'], fromJS({
        home: { items: ['80'], pendingItems: [], isLoading: false, hasMore: true, online: false },
      }));

    const store = createStore(reducer, state, applyMiddleware(thunk));
    const stop = store.dispatch(loaded.connectUserStream());
    const client = loaded.WebSocketClient.clients[0];

    client.readyState = loaded.WebSocketClient.OPEN;
    client.onopen();

    return { ...loaded, store, stop, client };
  };

  const calls = (path) => mockGet.mock.calls.filter(call => call[0] === path).length;

  const reconnect = (loaded, client) => {
    client.readyState = loaded.WebSocketClient.CLOSED;
    client.onclose();
    client.readyState = loaded.WebSocketClient.OPEN;
    client.onopen();
  };

  it('uses the emoji notification refresh when an enabled reconnect succeeds', async () => {
    routes[EMOJI_MUTES] = { data: emojiDocument };
    routes[NOTIFICATIONS] = { data: [] };
    routes[UNREAD] = { data: { count: 0 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const loaded = harness();

    loaded.availability.noteEmojiMuteEnabledLocally();
    loaded.emoji.installEmojiMutesForTests(emojiDocument);
    reconnect(loaded, loaded.client);
    await flush();

    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(UNREAD)).toBe(1);
    expect(calls(ANNOUNCEMENTS)).toBe(1);
    loaded.stop();
  });

  it('recovers notifications when the settings read fails or times out', async () => {
    routes[PREFERENCE] = { error: { response: { status: 500 } } };
    routes[NOTIFICATIONS] = { data: [] };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const loaded = harness();

    reconnect(loaded, loaded.client);
    await flush();

    expect(calls(PREFERENCE)).toBe(1);
    expect(calls(EMOJI_MUTES)).toBe(0);
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(ANNOUNCEMENTS)).toBe(1);
    loaded.stop();
  });

  it('recovers notifications when the settings read times out', async () => {
    routes[PREFERENCE] = { error: new Error('timeout') };
    routes[NOTIFICATIONS] = { data: [] };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const loaded = harness();

    reconnect(loaded, loaded.client);
    await flush();

    expect(calls(PREFERENCE)).toBe(1);
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(ANNOUNCEMENTS)).toBe(1);
    loaded.stop();
  });

  it('recovers notifications when an enabled document read fails', async () => {
    routes[EMOJI_MUTES] = { error: { response: { status: 500 } } };
    routes[NOTIFICATIONS] = { data: [] };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const loaded = harness();

    loaded.availability.noteEmojiMuteEnabledLocally();
    reconnect(loaded, loaded.client);
    await flush();

    expect(calls(EMOJI_MUTES)).toBe(1);
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(ANNOUNCEMENTS)).toBe(1);
    loaded.stop();
  });

  it('recovers notifications after an enabled notification 500 and stops after 429', async () => {
    routes[EMOJI_MUTES] = { data: emojiDocument };
    routes[HOME] = { data: [] };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[NOTIFICATIONS] = { error: { response: { status: 500 } } };
    const loaded = harness();

    loaded.availability.noteEmojiMuteEnabledLocally();
    loaded.emoji.installEmojiMutesForTests(emojiDocument);
    reconnect(loaded, loaded.client);
    await flush();

    expect(calls(NOTIFICATIONS)).toBe(2);
    expect(calls(ANNOUNCEMENTS)).toBe(1);

    routes[NOTIFICATIONS] = { error: { response: { status: 429 } } };
    reconnect(loaded, loaded.client);
    await flush();

    expect(calls(NOTIFICATIONS)).toBe(3);
    expect(calls(ANNOUNCEMENTS)).toBe(1);
    loaded.stop();
  });

  it('recovers notifications while emoji mute stays off and when it turns on', async () => {
    routes[PREFERENCE] = { data: preference(false) };
    routes[NOTIFICATIONS] = { data: [] };
    routes[UNREAD] = { data: { count: 0 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    routes[EMOJI_MUTES] = { data: emojiDocument };
    const loaded = harness();

    reconnect(loaded, loaded.client);
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(UNREAD)).toBe(1);
    expect(calls(ANNOUNCEMENTS)).toBe(1);
    expect(calls(EMOJI_MUTES)).toBe(0);

    routes[PREFERENCE] = { data: preference(true) };
    reconnect(loaded, loaded.client);
    await flush();

    expect(calls(NOTIFICATIONS)).toBe(2);
    expect(calls(UNREAD)).toBe(2);
    expect(calls(ANNOUNCEMENTS)).toBe(2);
    expect(calls(EMOJI_MUTES)).toBe(1);
    loaded.stop();
  });

  it('does not fetch notifications when a slow settings read returns after close', async () => {
    let release;

    routes[PREFERENCE] = {
      pending: new Promise(resolve => {
        release = resolve;
      }),
    };
    routes[NOTIFICATIONS] = { data: [] };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const loaded = harness();

    loaded.client.readyState = loaded.WebSocketClient.CLOSED;
    loaded.client.onclose();
    loaded.client.readyState = loaded.WebSocketClient.OPEN;
    loaded.client.onopen();
    expect(calls(PREFERENCE)).toBe(1);
    expect(calls(NOTIFICATIONS)).toBe(0);
    loaded.stop();
    release({ data: preference(false) });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(0);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
  });
});
