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

jest.mock('mastodon/api', () => ({
  __esModule: true,
  default: () => ({ get: (...args) => mockGet(...args) }),
  getLinks: () => ({ refs: [] }),
}));

jest.mock('mastodon/locales', () => ({
  getLocale: () => ({ messages: {} }),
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

jest.mock('../emoji_mutes', () => ({
  applyRemoteEmojiMutePreference: () => () => Promise.resolve(),
  syncEmojiMutes: () => () => Promise.resolve(),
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

const flush = async () => {
  for (let index = 0; index < 20; index += 1) {
    // Reducer updates settle on the expand promise, not on a timer.
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
};

const count = (path) => mockGet.mock.calls.filter(call => call[0] === path).length;

const nullCount = (list) => (list && list.filter ? list.filter(id => id === null).size : 0);

describe('streaming fallback with the timelines reducer', () => {
  let pending;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    pending = [];
    mockGet.mockImplementation((path) => new Promise((resolve, reject) => {
      pending.push({ path, resolve, reject });
    }));
    const WebSocketClient = require('@gamestdio/websocket').default;

    WebSocketClient.clients.length = 0;
    jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.useFakeTimers('modern');
    delete global.EventSource;
  });

  afterEach(() => {
    jest.useRealTimers();
    Math.random.mockRestore();
    delete global.EventSource;
  });

  const load = () => {
    const IntlMessageFormat = require('intl-messageformat');
    const IntlRelativeFormat = require('intl-relativeformat');

    [IntlMessageFormat, IntlRelativeFormat].forEach(Formatter => {
      if (!Formatter.__localeData__) {
        Formatter.__localeData__ = Object.create(null);
      }

      if (typeof Formatter.__addLocaleData !== 'function') {
        Formatter.__addLocaleData = (localeData) => {
          const entries = Array.isArray(localeData) ? localeData : [localeData];

          entries.forEach(entry => {
            if (entry && entry.locale) {
              Formatter.__localeData__[entry.locale.toLowerCase()] = entry;
            }
          });
        };
      }
    });

    const timelines = require('../../reducers/timelines').default;
    const notifications = require('../../reducers/notifications').default;
    const streaming = require('../streaming');
    const WebSocketClient = require('@gamestdio/websocket').default;

    return { timelines, notifications, WebSocketClient, ...streaming };
  };

  const buildStore = (baseUrl, timelinesState) => {
    const { timelines, notifications } = load();
    const reducer = combineReducers({
      timelines,
      notifications,
      meta: (state = ImmutableMap()) => state,
      settings: (state = ImmutableMap()) => state,
      relationships: (state = ImmutableMap()) => state,
      statuses: (state = ImmutableMap()) => state,
    });
    let state = reducer(undefined, { type: '@@INIT' });

    state = state
      .set('meta', fromJS({
        streaming_api_base_url: baseUrl,
        access_token: 'token-1',
        locale: 'en',
      }))
      .set('relationships', ImmutableMap())
      .set('statuses', ImmutableMap())
      .mergeIn(['timelines'], fromJS(timelinesState));

    return createStore(reducer, state, applyMiddleware(thunk));
  };

  const openSocket = (WebSocketClient) => {
    const client = WebSocketClient.clients[WebSocketClient.clients.length - 1];

    client.readyState = WebSocketClient.OPEN;
    client.onopen();

    return client;
  };

  const online = (store, timelineId) => store.getState().getIn(['timelines', timelineId, 'online']);
  const loading = (store, timelineId) => store.getState().getIn(['timelines', timelineId, 'isLoading']);
  const gaps = (store, timelineId) => {
    const timeline = store.getState().getIn(['timelines', timelineId]);

    return nullCount(timeline.get('items')) + nullCount(timeline.get('pendingItems'));
  };

  const resolveAt = async (index) => {
    pending[index].resolve({ status: 200, data: [], headers: {} });
    await flush();
  };

  it('defers the reconnect catch-up until the in-flight home request finishes', async () => {
    const { connectUserStream, WebSocketClient } = load();
    const store = buildStore('ws://example.test', {
      home: { items: ['80'], pendingItems: [], isLoading: false, hasMore: true, online: false },
    });
    const stop = store.dispatch(connectUserStream());
    const client = openSocket(WebSocketClient);

    client.readyState = WebSocketClient.CLOSED;
    client.onclose();
    jest.advanceTimersByTime(1);

    expect(count('/api/v1/timelines/home')).toBe(1);
    expect(loading(store, 'home')).toBe(true);

    client.readyState = WebSocketClient.OPEN;
    client.onopen();

    expect(count('/api/v1/timelines/home')).toBe(1);
    expect(loading(store, 'home')).toBe(true);
    expect(online(store, 'home')).toBe(true);

    await resolveAt(0);

    expect(count('/api/v1/timelines/home')).toBe(2);
    expect(loading(store, 'home')).toBe(true);
    stop();
  });

  it('does not start a deferred catch-up after the subscription is closed or disconnected again', async () => {
    const { connectUserStream, WebSocketClient } = load();
    const store = buildStore('ws://example.test', {
      home: { items: ['80'], pendingItems: [], isLoading: false, hasMore: true, online: false },
    });
    const stop = store.dispatch(connectUserStream());
    const client = openSocket(WebSocketClient);

    client.readyState = WebSocketClient.CLOSED;
    client.onclose();
    jest.advanceTimersByTime(1);
    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    await flush();
    expect(count('/api/v1/timelines/home')).toBe(1);

    expect(count('/api/v1/notifications')).toBe(1);
    expect(count('/api/v1/announcements')).toBe(0);
    stop();
    await resolveAt(0);
    await resolveAt(1);
    jest.advanceTimersByTime(120000);

    expect(count('/api/v1/timelines/home')).toBe(1);
    expect(count('/api/v1/notifications')).toBe(1);
    expect(count('/api/v1/announcements')).toBe(0);

    const again = store.dispatch(connectUserStream());
    const againClient = openSocket(WebSocketClient);

    againClient.readyState = WebSocketClient.CLOSED;
    againClient.onclose();
    jest.advanceTimersByTime(1);
    againClient.readyState = WebSocketClient.OPEN;
    againClient.onopen();
    againClient.readyState = WebSocketClient.CLOSED;
    againClient.onclose();
    const homeRequest = pending.filter(item => item.path === '/api/v1/timelines/home').pop();

    homeRequest.resolve({ status: 200, data: [], headers: {} });
    await flush();
    expect(count('/api/v1/timelines/home')).toBe(2);
    expect(count('/api/v1/announcements')).toBe(0);
    jest.advanceTimersByTime(1);
    expect(count('/api/v1/timelines/home')).toBe(3);
    again();
  });

  it('keeps one shared-socket disconnect from inserting two gaps', () => {
    const { connectListStream, WebSocketClient } = load();
    const store = buildStore('ws://example.test', {
      'list:4': { items: ['15', '14'], pendingItems: [], isLoading: false, hasMore: true, online: false },
    });
    const first = store.dispatch(connectListStream('4'));
    const second = store.dispatch(connectListStream('4'));
    const client = openSocket(WebSocketClient);

    expect(online(store, 'list:4')).toBe(true);
    expect(gaps(store, 'list:4')).toBe(0);

    client.readyState = WebSocketClient.CLOSED;
    client.onclose();

    expect(online(store, 'list:4')).toBe(false);
    expect(gaps(store, 'list:4')).toBe(1);
    first();
    second();
  });

  it('drops a shared list only when the last independent event source disconnects', () => {
    const instances = [];

    function EventSource(url) {
      this.url = url;
      this.listeners = {};
      this.closed = false;
      instances.push(this);
    }

    EventSource.prototype.addEventListener = function addEventListener(type, handler) {
      this.listeners[type] = handler;
    };
    EventSource.prototype.close = function close() {
      this.closed = true;
    };
    global.EventSource = EventSource;

    const { connectListStream } = load();
    const store = buildStore('https://example.test', {
      'list:4': { items: ['15', '14'], pendingItems: [], isLoading: false, hasMore: true, online: false },
    });
    const stopA = store.dispatch(connectListStream('4'));
    const stopB = store.dispatch(connectListStream('4'));
    const sourceA = instances[0];
    const sourceB = instances[1];

    sourceA.onopen();
    sourceB.onopen();
    expect(online(store, 'list:4')).toBe(true);
    expect(gaps(store, 'list:4')).toBe(0);

    sourceA.onerror();
    expect(online(store, 'list:4')).toBe(true);
    expect(gaps(store, 'list:4')).toBe(0);

    sourceA.onopen();
    expect(online(store, 'list:4')).toBe(true);
    expect(count('/api/v1/timelines/list/4')).toBe(1);

    stopA();
    expect(sourceA.closed).toBe(true);
    expect(online(store, 'list:4')).toBe(true);
    expect(gaps(store, 'list:4')).toBe(0);

    sourceB.onerror();
    expect(online(store, 'list:4')).toBe(false);
    expect(gaps(store, 'list:4')).toBe(1);
    stopB();
  });

  it('recovers notifications once on reconnect when emoji mute does not refresh them', async () => {
    const { connectUserStream, WebSocketClient } = load();
    const store = buildStore('ws://example.test', {
      home: { items: ['80'], pendingItems: [], isLoading: false, hasMore: true, online: false },
    });
    const stop = store.dispatch(connectUserStream());
    const client = openSocket(WebSocketClient);
    const resolveNext = async (path) => {
      const request = pending.filter(item => item.path === path && !item.settled).shift();

      request.settled = true;
      request.resolve({ status: 200, data: [], headers: {} });
      await flush();
    };

    jest.advanceTimersByTime(120000);
    expect(count('/api/v1/notifications')).toBe(0);
    expect(count('/api/v1/announcements')).toBe(0);

    client.readyState = WebSocketClient.CLOSED;
    client.onclose();
    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    await flush();
    expect(count('/api/v1/timelines/home')).toBe(1);
    expect(count('/api/v1/notifications')).toBe(1);
    expect(count('/api/v1/announcements')).toBe(0);
    await resolveNext('/api/v1/timelines/home');
    await resolveNext('/api/v1/notifications');
    expect(count('/api/v1/announcements')).toBe(1);
    await resolveNext('/api/v1/announcements');
    jest.advanceTimersByTime(120000);
    expect(count('/api/v1/notifications')).toBe(1);
    expect(count('/api/v1/announcements')).toBe(1);
    expect(count('/api/v1/timelines/home')).toBe(1);

    client.readyState = WebSocketClient.CLOSED;
    client.onclose();
    jest.advanceTimersByTime(1);
    expect(count('/api/v1/timelines/home')).toBe(2);
    await resolveNext('/api/v1/timelines/home');
    expect(count('/api/v1/notifications')).toBe(2);
    expect(loading(store, 'home')).toBe(false);
    expect(store.getState().getIn(['notifications', 'isLoading'])).toBe(true);
    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    await flush();
    expect(count('/api/v1/notifications')).toBe(2);
    expect(count('/api/v1/announcements')).toBe(1);
    await resolveNext('/api/v1/notifications');
    expect(count('/api/v1/notifications')).toBe(3);
    await resolveNext('/api/v1/notifications');
    expect(count('/api/v1/announcements')).toBe(2);

    const beforeClose = count('/api/v1/notifications');

    stop();
    jest.advanceTimersByTime(120000);
    expect(count('/api/v1/notifications')).toBe(beforeClose);
    expect(count('/api/v1/announcements')).toBe(2);
  });

  it('keeps a single notification waiter across 100 reconnects and stops after 429', async () => {
    const { connectUserStream, WebSocketClient } = load();
    const { notificationFlightWaiterCount } = require('../notifications');
    const store = buildStore('ws://example.test', {
      home: { items: ['80'], pendingItems: [], isLoading: false, hasMore: true, online: false },
    });
    const stop = store.dispatch(connectUserStream());
    const client = openSocket(WebSocketClient);

    client.readyState = WebSocketClient.CLOSED;
    client.onclose();
    jest.advanceTimersByTime(1);
    pending.filter(item => item.path === '/api/v1/timelines/home').pop().resolve({ status: 200, data: [], headers: {} });
    await flush();
    expect(count('/api/v1/notifications')).toBe(1);
    expect(store.getState().getIn(['notifications', 'isLoading'])).toBe(true);

    for (let index = 0; index < 100; index += 1) {
      client.readyState = WebSocketClient.OPEN;
      client.onopen();
      // eslint-disable-next-line no-await-in-loop
      await flush();
      expect(notificationFlightWaiterCount()).toBe(1);
      client.readyState = WebSocketClient.CLOSED;
      client.onclose();
      expect(notificationFlightWaiterCount()).toBe(0);
    }

    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    await flush();
    expect(notificationFlightWaiterCount()).toBe(1);
    expect(count('/api/v1/notifications')).toBe(1);

    pending.filter(item => item.path === '/api/v1/notifications').pop().reject({ response: { status: 429 } });
    await flush();

    expect(count('/api/v1/notifications')).toBe(1);
    expect(count('/api/v1/announcements')).toBe(0);
    expect(notificationFlightWaiterCount()).toBe(0);

    stop();
    jest.advanceTimersByTime(120000);
    expect(count('/api/v1/notifications')).toBe(1);
  });

  it('drops fallback waiters across 100 timed reconnects and does not continue after 429', async () => {
    const { connectUserStream, WebSocketClient } = load();
    const { notificationFlightWaiterCount } = require('../notifications');
    const store = buildStore('ws://example.test', {
      home: { items: ['80'], pendingItems: [], isLoading: false, hasMore: true, online: false },
    });
    const stop = store.dispatch(connectUserStream());
    const client = openSocket(WebSocketClient);

    client.readyState = WebSocketClient.CLOSED;
    client.onclose();
    jest.advanceTimersByTime(1);
    pending.filter(item => item.path === '/api/v1/timelines/home').pop().resolve({ status: 200, data: [], headers: {} });
    await flush();
    expect(count('/api/v1/notifications')).toBe(1);
    expect(store.getState().getIn(['notifications', 'isLoading'])).toBe(true);
    expect(notificationFlightWaiterCount()).toBe(0);

    for (let index = 0; index < 100; index += 1) {
      client.readyState = WebSocketClient.OPEN;
      client.onopen();
      // eslint-disable-next-line no-await-in-loop
      await flush();
      expect(notificationFlightWaiterCount()).toBe(1);
      client.readyState = WebSocketClient.CLOSED;
      client.onclose();
      expect(notificationFlightWaiterCount()).toBe(0);
      jest.advanceTimersByTime(1);
      expect(notificationFlightWaiterCount()).toBeLessThanOrEqual(1);
    }

    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    await flush();
    client.readyState = WebSocketClient.CLOSED;
    client.onclose();
    expect(notificationFlightWaiterCount()).toBe(0);

    pending.filter(item => item.path === '/api/v1/notifications').pop().reject({ response: { status: 429 } });
    await flush();

    expect(count('/api/v1/notifications')).toBe(1);
    expect(count('/api/v1/announcements')).toBe(0);
    expect(notificationFlightWaiterCount()).toBe(0);
    stop();
    jest.advanceTimersByTime(120000);
    expect(count('/api/v1/notifications')).toBe(1);
    expect(count('/api/v1/announcements')).toBe(0);
  });
});
