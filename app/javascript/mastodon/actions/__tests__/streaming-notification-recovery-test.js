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
  noteExternalFeedOutage: jest.fn(),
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

const mentionNotification = {
  id: '9',
  type: 'mention',
  created_at: '2026-01-01T00:00:00.000Z',
  account: {
    id: '2',
    acct: 'user',
    username: 'user',
    display_name: 'User',
    emojis: [],
    note: '',
    followed_message: '',
    url: 'https://example.test/@user',
  },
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
    const emojiMutes = require('../../reducers/emoji_mutes').default;
    const streaming = require('../streaming');
    const notificationActions = require('../notifications');
    const emoji = require('../../features/emoji/emoji_mute_store');
    const availability = require('../../features/emoji/emoji_mute_availability');
    const WebSocketClient = require('@gamestdio/websocket').default;

    emoji.resetEmojiMuteStoreForTests();

    return { timelines, notifications, emojiMutes, WebSocketClient, emoji, availability, ...streaming, ...notificationActions };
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
      emojiMutes: loaded.emojiMutes,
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
    expect(calls(UNREAD)).toBe(0);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    expect(loaded.emoji.emojiMutePreferenceConfirming()).toBe(false);
    expect(loaded.availability.currentEmojiMuteBoot().availability).toBe('disabled');
    expect(loaded.store.getState().getIn(['emojiMutes', 'availability'])).toBe('disabled');
  });

  it('applies an enabled document that resolves after disconnect without notification reads', async () => {
    let release;

    routes[EMOJI_MUTES] = {
      pending: new Promise(resolve => {
        release = resolve;
      }),
    };
    routes[NOTIFICATIONS] = { data: [] };
    routes[UNREAD] = { data: { count: 0 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const loaded = harness();

    loaded.availability.noteEmojiMuteEnabledLocally();
    reconnect(loaded, loaded.client);
    expect(calls(EMOJI_MUTES)).toBe(1);
    expect(calls(NOTIFICATIONS)).toBe(0);
    loaded.client.readyState = loaded.WebSocketClient.CLOSED;
    loaded.client.onclose();
    release({ data: emojiDocument });
    await flush();

    expect(calls(NOTIFICATIONS)).toBe(0);
    expect(calls(UNREAD)).toBe(0);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    expect(loaded.emoji.appliedEmojiMuteRevision()).toBe('2');
    expect(loaded.emoji.emojiMuteDocumentReady()).toBe(true);
    expect(loaded.availability.currentEmojiMuteBoot().availability).toBe('enabled');
    expect(loaded.store.getState().getIn(['emojiMutes', 'phase'])).toBe('ready');
    loaded.stop();
  });

  it('applies an enabled document that resolves after dispose without notification reads', async () => {
    let release;

    routes[EMOJI_MUTES] = {
      pending: new Promise(resolve => {
        release = resolve;
      }),
    };
    routes[NOTIFICATIONS] = { data: [] };
    routes[UNREAD] = { data: { count: 0 } };
    routes[HOME] = { data: [] };
    const loaded = harness();

    loaded.availability.noteEmojiMuteEnabledLocally();
    reconnect(loaded, loaded.client);
    expect(calls(EMOJI_MUTES)).toBe(1);
    loaded.stop();
    release({ data: emojiDocument });
    await flush();

    expect(calls(NOTIFICATIONS)).toBe(0);
    expect(calls(UNREAD)).toBe(0);
    expect(loaded.emoji.emojiMuteDocumentReady()).toBe(true);
    expect(loaded.availability.currentEmojiMuteBoot().availability).toBe('enabled');
  });

  it('applies an off-to-on document that resolves after close without notification reads', async () => {
    let release;

    routes[PREFERENCE] = { data: preference(true) };
    routes[EMOJI_MUTES] = {
      pending: new Promise(resolve => {
        release = resolve;
      }),
    };
    routes[NOTIFICATIONS] = { data: [] };
    routes[UNREAD] = { data: { count: 0 } };
    routes[HOME] = { data: [] };
    const loaded = harness();

    reconnect(loaded, loaded.client);
    await flush();
    expect(calls(PREFERENCE)).toBe(1);
    expect(calls(EMOJI_MUTES)).toBe(1);
    expect(calls(NOTIFICATIONS)).toBe(0);
    loaded.stop();
    release({ data: emojiDocument });
    await flush();

    expect(calls(NOTIFICATIONS)).toBe(0);
    expect(calls(UNREAD)).toBe(0);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    expect(loaded.emoji.emojiMuteDocumentReady()).toBe(true);
    expect(loaded.emoji.emojiMutePreferenceConfirming()).toBe(false);
    expect(loaded.availability.currentEmojiMuteBoot().availability).toBe('enabled');
    expect(loaded.store.getState().getIn(['emojiMutes', 'availability'])).toBe('enabled');
  });

  it('does not read unread count when a notification refresh resolves after disconnect or dispose', async () => {
    let release;

    routes[EMOJI_MUTES] = { data: emojiDocument };
    routes[NOTIFICATIONS] = {
      pending: new Promise(resolve => {
        release = resolve;
      }),
    };
    routes[UNREAD] = { data: { count: 4 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const disconnected = harness();

    disconnected.availability.noteEmojiMuteEnabledLocally();
    disconnected.emoji.installEmojiMutesForTests(emojiDocument);
    reconnect(disconnected, disconnected.client);
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(UNREAD)).toBe(0);
    disconnected.client.readyState = disconnected.WebSocketClient.CLOSED;
    disconnected.client.onclose();
    release({ data: [] });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(UNREAD)).toBe(0);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    expect(disconnected.emoji.emojiMuteDocumentReady()).toBe(true);
    disconnected.stop();

    let releaseDispose;

    routes[NOTIFICATIONS] = {
      pending: new Promise(resolve => {
        releaseDispose = resolve;
      }),
    };
    const disposed = harness();

    disposed.availability.noteEmojiMuteEnabledLocally();
    disposed.emoji.installEmojiMutesForTests(emojiDocument);
    reconnect(disposed, disposed.client);
    await flush();
    const before = calls(NOTIFICATIONS);

    expect(before).toBe(2);
    disposed.stop();
    releaseDispose({ data: [] });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(before);
    expect(calls(UNREAD)).toBe(0);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
  });

  it('does not add a notification read when an enabled reconnect sees a prior 429', async () => {
    let rejectNotifications;

    routes[EMOJI_MUTES] = { data: emojiDocument };
    routes[NOTIFICATIONS] = {
      pending: new Promise((resolve, reject) => {
        rejectNotifications = reject;
      }),
    };
    routes[UNREAD] = { data: { count: 1 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const loaded = harness();

    loaded.store.dispatch(loaded.expandNotifications());
    expect(calls(NOTIFICATIONS)).toBe(1);
    loaded.availability.noteEmojiMuteEnabledLocally();
    loaded.emoji.installEmojiMutesForTests(emojiDocument);
    reconnect(loaded, loaded.client);
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(UNREAD)).toBe(0);
    rejectNotifications({ response: { status: 429 } });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(UNREAD)).toBe(0);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    expect(loaded.emoji.emojiMuteDocumentReady()).toBe(true);
    loaded.stop();
  });

  it('stops after an unread 429 and keeps the delivered notification list', async () => {
    routes[EMOJI_MUTES] = { data: emojiDocument };
    routes[NOTIFICATIONS] = {
      data: [mentionNotification],
    };
    routes[UNREAD] = { error: { response: { status: 429 } } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const loaded = harness();

    loaded.availability.noteEmojiMuteEnabledLocally();
    loaded.emoji.installEmojiMutesForTests(emojiDocument);
    reconnect(loaded, loaded.client);
    await flush();

    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(UNREAD)).toBe(1);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    expect(mockGet.mock.calls.some(call => String(call[0]).indexOf('/api/v1/accounts/relationships') === 0)).toBe(false);
    expect(loaded.store.getState().getIn(['notifications', 'items']).some(item => item.get('id') === '9')).toBe(true);
    expect(loaded.store.getState().getIn(['notifications', 'isLoading'])).toBe(false);
    loaded.stop();
  });

  it('uses the reveal result when a document resolves as disabled and the notification read is limited', async () => {
    let release;

    routes[EMOJI_MUTES] = {
      pending: new Promise(resolve => {
        release = resolve;
      }),
    };
    routes[NOTIFICATIONS] = { error: { response: { status: 429 } } };
    routes[UNREAD] = { data: { count: 0 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const loaded = harness();

    loaded.availability.noteEmojiMuteEnabledLocally();
    reconnect(loaded, loaded.client);
    expect(calls(EMOJI_MUTES)).toBe(1);
    release({
      data: {
        revision: '2',
        enabled: false,
        explicit: true,
        emoji_mutes: [],
      },
    });
    await flush();

    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(UNREAD)).toBe(0);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    expect(loaded.availability.currentEmojiMuteBoot().availability).toBe('disabled');
    expect(loaded.emoji.emojiMutePreferenceConfirming()).toBe(false);
    expect(loaded.store.getState().getIn(['emojiMutes', 'availability'])).toBe('disabled');
    loaded.stop();
  });

  it('does not let a finished 429 block the next enabled reconnect', async () => {
    let rejectNotifications;

    routes[EMOJI_MUTES] = { data: emojiDocument };
    routes[NOTIFICATIONS] = {
      pending: new Promise((resolve, reject) => {
        rejectNotifications = reject;
      }),
    };
    routes[UNREAD] = { data: { count: 0 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const loaded = harness();

    loaded.store.dispatch(loaded.expandNotifications());
    loaded.availability.noteEmojiMuteEnabledLocally();
    loaded.emoji.installEmojiMutesForTests(emojiDocument);
    reconnect(loaded, loaded.client);
    await flush();
    rejectNotifications({ response: { status: 429 } });
    await flush();

    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    jest.advanceTimersByTime(120000);
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(ANNOUNCEMENTS)).toBe(0);

    routes[NOTIFICATIONS] = { data: [] };
    loaded.client.readyState = loaded.WebSocketClient.CLOSED;
    loaded.client.onclose();
    loaded.client.readyState = loaded.WebSocketClient.OPEN;
    loaded.client.onopen();
    await flush();

    expect(calls(NOTIFICATIONS)).toBe(2);
    expect(calls(ANNOUNCEMENTS)).toBe(1);
    loaded.stop();
  });

  it('does not let a finished 429 block the next disabled reconnect', async () => {
    let rejectNotifications;

    routes[PREFERENCE] = { data: preference(false) };
    routes[NOTIFICATIONS] = {
      pending: new Promise((resolve, reject) => {
        rejectNotifications = reject;
      }),
    };
    routes[UNREAD] = { data: { count: 0 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const loaded = harness();

    loaded.store.dispatch(loaded.expandNotifications());
    reconnect(loaded, loaded.client);
    await flush();
    rejectNotifications({ response: { status: 429 } });
    await flush();

    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    jest.advanceTimersByTime(120000);
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(ANNOUNCEMENTS)).toBe(0);

    routes[NOTIFICATIONS] = { data: [] };
    loaded.client.readyState = loaded.WebSocketClient.CLOSED;
    loaded.client.onclose();
    loaded.client.readyState = loaded.WebSocketClient.OPEN;
    loaded.client.onopen();
    await flush();

    expect(calls(NOTIFICATIONS)).toBe(2);
    expect(calls(ANNOUNCEMENTS)).toBe(1);
    loaded.stop();
  });

  it('settles emoji sync when a notification wait is cancelled and ignores the later response', async () => {
    let release;
    let rejectDispose;

    routes[EMOJI_MUTES] = { data: emojiDocument };
    routes[NOTIFICATIONS] = {
      pending: new Promise(resolve => {
        release = resolve;
      }),
    };
    routes[UNREAD] = { data: { count: 3 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const loaded = harness();
    const { notificationFlightWaiterCount } = require('../notifications');
    const { emojiMuteSyncInFlight } = require('../emoji_mutes');

    loaded.store.dispatch(loaded.expandNotifications());
    loaded.availability.noteEmojiMuteEnabledLocally();
    loaded.emoji.installEmojiMutesForTests(emojiDocument);
    reconnect(loaded, loaded.client);
    await flush();
    expect(notificationFlightWaiterCount()).toBe(1);
    expect(emojiMuteSyncInFlight()).toBe(true);

    loaded.client.readyState = loaded.WebSocketClient.CLOSED;
    loaded.client.onclose();
    await flush();
    expect(notificationFlightWaiterCount()).toBe(0);
    expect(emojiMuteSyncInFlight()).toBe(false);
    release({ data: [] });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(UNREAD)).toBe(0);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    loaded.stop();

    routes[NOTIFICATIONS] = {
      pending: new Promise((resolve, reject) => {
        rejectDispose = reject;
      }),
    };
    const disposed = harness();

    disposed.store.dispatch(disposed.expandNotifications());
    disposed.availability.noteEmojiMuteEnabledLocally();
    disposed.emoji.installEmojiMutesForTests(emojiDocument);
    reconnect(disposed, disposed.client);
    await flush();
    expect(notificationFlightWaiterCount()).toBe(1);
    expect(emojiMuteSyncInFlight()).toBe(true);
    disposed.stop();
    await flush();
    expect(notificationFlightWaiterCount()).toBe(0);
    expect(emojiMuteSyncInFlight()).toBe(false);
    rejectDispose({ response: { status: 429 } });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(2);
    expect(calls(UNREAD)).toBe(0);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
  });

  it('does not let a cancelled emoji sync clear a newer sync', async () => {
    let releaseNotes;
    let releaseDocument;

    routes[EMOJI_MUTES] = { data: emojiDocument };
    routes[NOTIFICATIONS] = {
      pending: new Promise(resolve => {
        releaseNotes = resolve;
      }),
    };
    routes[UNREAD] = { data: { count: 0 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const loaded = harness();
    const { notificationFlightWaiterCount } = require('../notifications');
    const { emojiMuteSyncInFlight } = require('../emoji_mutes');

    loaded.store.dispatch(loaded.expandNotifications());
    loaded.availability.noteEmojiMuteEnabledLocally();
    loaded.emoji.installEmojiMutesForTests(emojiDocument);
    reconnect(loaded, loaded.client);
    await flush();
    expect(notificationFlightWaiterCount()).toBe(1);
    expect(emojiMuteSyncInFlight()).toBe(true);

    routes[EMOJI_MUTES] = {
      pending: new Promise(resolve => {
        releaseDocument = resolve;
      }),
    };
    loaded.client.readyState = loaded.WebSocketClient.CLOSED;
    loaded.client.onclose();
    loaded.client.readyState = loaded.WebSocketClient.OPEN;
    loaded.client.onopen();
    await flush();

    expect(notificationFlightWaiterCount()).toBe(0);
    expect(emojiMuteSyncInFlight()).toBe(true);
    releaseNotes({ data: [] });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(emojiMuteSyncInFlight()).toBe(true);
    releaseDocument({ data: emojiDocument });
    await flush();
    loaded.stop();
  });

  const relationshipCalls = () => mockGet.mock.calls.filter(call => String(call[0]).indexOf('/api/v1/accounts/relationships') === 0).length;

  it('joins a notification read that starts during an enabled sync', async () => {
    let releaseDocument;
    let rejectNotes;

    routes[EMOJI_MUTES] = {
      pending: new Promise(resolve => {
        releaseDocument = resolve;
      }),
    };
    routes[NOTIFICATIONS] = {
      pending: new Promise((resolve, reject) => {
        rejectNotes = reject;
      }),
    };
    routes[UNREAD] = { data: { count: 0 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const limited = harness();

    limited.availability.noteEmojiMuteEnabledLocally();
    reconnect(limited, limited.client);
    expect(calls(EMOJI_MUTES)).toBe(1);
    expect(calls(NOTIFICATIONS)).toBe(0);
    limited.store.dispatch(limited.expandNotifications());
    expect(calls(NOTIFICATIONS)).toBe(1);
    releaseDocument({ data: emojiDocument });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(1);
    rejectNotes({ response: { status: 429 } });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    limited.stop();

    releaseDocument = null;
    rejectNotes = null;
    routes[EMOJI_MUTES] = {
      pending: new Promise(resolve => {
        releaseDocument = resolve;
      }),
    };
    routes[NOTIFICATIONS] = {
      pending: new Promise((resolve, reject) => {
        rejectNotes = reject;
      }),
    };
    const recovered = harness();

    recovered.availability.noteEmojiMuteEnabledLocally();
    reconnect(recovered, recovered.client);
    recovered.store.dispatch(recovered.expandNotifications());
    releaseDocument({ data: emojiDocument });
    await flush();
    routes[NOTIFICATIONS] = { data: [] };
    rejectNotes({ response: { status: 500 } });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(3);
    expect(calls(ANNOUNCEMENTS)).toBe(1);
    recovered.stop();
  });

  it('joins a notification read that starts during a disabled sync', async () => {
    let releasePreference;
    let rejectNotes;

    routes[PREFERENCE] = {
      pending: new Promise(resolve => {
        releasePreference = resolve;
      }),
    };
    routes[NOTIFICATIONS] = {
      pending: new Promise((resolve, reject) => {
        rejectNotes = reject;
      }),
    };
    routes[UNREAD] = { data: { count: 0 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const limited = harness();

    reconnect(limited, limited.client);
    expect(calls(PREFERENCE)).toBe(1);
    limited.store.dispatch(limited.expandNotifications());
    expect(calls(NOTIFICATIONS)).toBe(1);
    releasePreference({ data: preference(false) });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(1);
    rejectNotes({ response: { status: 429 } });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    limited.stop();

    releasePreference = null;
    rejectNotes = null;
    routes[PREFERENCE] = {
      pending: new Promise(resolve => {
        releasePreference = resolve;
      }),
    };
    routes[NOTIFICATIONS] = {
      pending: new Promise((resolve, reject) => {
        rejectNotes = reject;
      }),
    };
    const recovered = harness();

    reconnect(recovered, recovered.client);
    recovered.store.dispatch(recovered.expandNotifications());
    releasePreference({ data: preference(false) });
    await flush();
    routes[NOTIFICATIONS] = { data: [] };
    routes[UNREAD] = { data: { count: 0 } };
    rejectNotes({ response: { status: 500 } });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(3);
    expect(calls(ANNOUNCEMENTS)).toBe(1);
    recovered.stop();
  });

  it('does not fetch relationships when unread settles after disconnect', async () => {
    let releaseSuccess;
    let rejectFailure;

    routes[EMOJI_MUTES] = { data: emojiDocument };
    routes[NOTIFICATIONS] = { data: [mentionNotification] };
    routes[UNREAD] = {
      pending: new Promise(resolve => {
        releaseSuccess = resolve;
      }),
    };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const disconnected = harness();

    disconnected.availability.noteEmojiMuteEnabledLocally();
    disconnected.emoji.installEmojiMutesForTests(emojiDocument);
    reconnect(disconnected, disconnected.client);
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(1);
    expect(calls(UNREAD)).toBe(1);
    disconnected.client.readyState = disconnected.WebSocketClient.CLOSED;
    disconnected.client.onclose();
    releaseSuccess({ data: { count: 1 } });
    await flush();
    expect(relationshipCalls()).toBe(0);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    expect(disconnected.store.getState().getIn(['notifications', 'items']).some(item => item.get('id') === '9')).toBe(true);
    disconnected.stop();

    routes[UNREAD] = {
      pending: new Promise((resolve, reject) => {
        rejectFailure = reject;
      }),
    };
    const failed = harness();

    failed.availability.noteEmojiMuteEnabledLocally();
    failed.emoji.installEmojiMutesForTests(emojiDocument);
    reconnect(failed, failed.client);
    await flush();
    failed.client.readyState = failed.WebSocketClient.CLOSED;
    failed.client.onclose();
    rejectFailure({ response: { status: 500 } });
    await flush();
    expect(relationshipCalls()).toBe(0);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    expect(failed.store.getState().getIn(['notifications', 'items']).some(item => item.get('id') === '9')).toBe(true);
    failed.stop();
  });

  it('follows the later notification read when the reconnect read already succeeded', async () => {
    let releaseDocument;
    let releaseFirst;
    let rejectSecond;

    routes[EMOJI_MUTES] = {
      pending: new Promise(resolve => {
        releaseDocument = resolve;
      }),
    };
    routes[NOTIFICATIONS] = {
      pending: new Promise(resolve => {
        releaseFirst = resolve;
      }),
    };
    routes[UNREAD] = { data: { count: 0 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const limited = harness();

    limited.availability.noteEmojiMuteEnabledLocally();
    limited.store.dispatch(limited.expandNotifications());
    expect(calls(NOTIFICATIONS)).toBe(1);
    reconnect(limited, limited.client);
    releaseFirst({ data: [] });
    await flush();
    routes[NOTIFICATIONS] = {
      pending: new Promise((resolve, reject) => {
        rejectSecond = reject;
      }),
    };
    limited.store.dispatch(limited.expandNotifications());
    expect(calls(NOTIFICATIONS)).toBe(2);
    releaseDocument({ data: emojiDocument });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(2);
    rejectSecond({ response: { status: 429 } });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(2);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    limited.stop();

    releaseDocument = null;
    releaseFirst = null;
    rejectSecond = null;
    routes[EMOJI_MUTES] = {
      pending: new Promise(resolve => {
        releaseDocument = resolve;
      }),
    };
    routes[NOTIFICATIONS] = {
      pending: new Promise(resolve => {
        releaseFirst = resolve;
      }),
    };
    const recovered = harness();

    recovered.availability.noteEmojiMuteEnabledLocally();
    recovered.store.dispatch(recovered.expandNotifications());
    reconnect(recovered, recovered.client);
    releaseFirst({ data: [] });
    await flush();
    routes[NOTIFICATIONS] = {
      pending: new Promise((resolve, reject) => {
        rejectSecond = reject;
      }),
    };
    recovered.store.dispatch(recovered.expandNotifications());
    releaseDocument({ data: emojiDocument });
    await flush();
    routes[NOTIFICATIONS] = { data: [] };
    rejectSecond({ response: { status: 500 } });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(5);
    expect(calls(ANNOUNCEMENTS)).toBe(1);
    recovered.stop();
  });

  it('does not treat a newer notification read as success after the watched read settles', async () => {
    let releaseFirst;
    let rejectSecond;
    const firstRead = new Promise(resolve => {
      releaseFirst = resolve;
    });

    routes[EMOJI_MUTES] = { data: emojiDocument };
    routes[NOTIFICATIONS] = { pending: firstRead };
    routes[UNREAD] = { data: { count: 0 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const loaded = harness();
    const { notificationFlightWaiterCount } = require('../notifications');

    loaded.availability.noteEmojiMuteEnabledLocally();
    loaded.emoji.installEmojiMutesForTests(emojiDocument);
    loaded.store.dispatch(loaded.expandNotifications());
    reconnect(loaded, loaded.client);
    await flush();
    expect(notificationFlightWaiterCount()).toBe(1);
    firstRead.then(() => {
      routes[NOTIFICATIONS] = {
        pending: new Promise((resolve, reject) => {
          rejectSecond = reject;
        }),
      };
      loaded.store.dispatch(loaded.expandNotifications());
    }).catch(() => {});
    releaseFirst({ data: [] });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(2);
    rejectSecond({ response: { status: 429 } });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(2);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    loaded.stop();
  });

  it('follows the later notification read through the disabled streaming recovery', async () => {
    let rejectPreference;
    let releaseFirst;
    let rejectSecond;

    routes[PREFERENCE] = {
      pending: new Promise((resolve, reject) => {
        rejectPreference = reject;
      }),
    };
    routes[NOTIFICATIONS] = {
      pending: new Promise(resolve => {
        releaseFirst = resolve;
      }),
    };
    routes[UNREAD] = { data: { count: 0 } };
    routes[ANNOUNCEMENTS] = { data: [] };
    routes[HOME] = { data: [] };
    const limited = harness();

    limited.store.dispatch(limited.expandNotifications());
    reconnect(limited, limited.client);
    releaseFirst({ data: [] });
    await flush();
    routes[NOTIFICATIONS] = {
      pending: new Promise((resolve, reject) => {
        rejectSecond = reject;
      }),
    };
    limited.store.dispatch(limited.expandNotifications());
    expect(calls(NOTIFICATIONS)).toBe(2);
    rejectPreference({ response: { status: 500 } });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(2);
    rejectSecond({ response: { status: 429 } });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(2);
    expect(calls(ANNOUNCEMENTS)).toBe(0);
    limited.stop();

    rejectPreference = null;
    releaseFirst = null;
    rejectSecond = null;
    routes[PREFERENCE] = {
      pending: new Promise((resolve, reject) => {
        rejectPreference = reject;
      }),
    };
    routes[NOTIFICATIONS] = {
      pending: new Promise(resolve => {
        releaseFirst = resolve;
      }),
    };
    const recovered = harness();

    recovered.store.dispatch(recovered.expandNotifications());
    reconnect(recovered, recovered.client);
    releaseFirst({ data: [] });
    await flush();
    routes[NOTIFICATIONS] = {
      pending: new Promise((resolve, reject) => {
        rejectSecond = reject;
      }),
    };
    recovered.store.dispatch(recovered.expandNotifications());
    rejectPreference({ response: { status: 500 } });
    await flush();
    routes[NOTIFICATIONS] = { data: [] };
    rejectSecond({ response: { status: 500 } });
    await flush();
    expect(calls(NOTIFICATIONS)).toBe(5);
    expect(calls(ANNOUNCEMENTS)).toBe(1);
    recovered.stop();
  });
});
