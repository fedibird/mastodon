import { Map as ImmutableMap, fromJS } from 'immutable';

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

  return {
    __esModule: true,
    default: WebSocketClient,
  };
});

jest.mock('../../api', () => ({
  __esModule: true,
  default: () => ({
    get: (...args) => mockGet(...args),
  }),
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

jest.mock('../emoji_mutes', () => ({
  applyRemoteEmojiMutePreference: () => () => Promise.resolve(),
  syncEmojiMutes: () => () => Promise.resolve(),
}));

jest.mock('../external_boosts', () => ({
  receiveExternalLinkBoostChanged: payload => ({ type: 'EXTERNAL_BOOST', payload }),
  reconcileHeldExternalBoosts: jest.fn(() => ({ type: 'RECONCILE_BOOSTS' })),
}));

jest.mock('../external_feeds', () => ({
  bindExternalFeedVisibility: jest.fn(() => ({ type: 'BIND_EXTERNAL' })),
  noteExternalFeedOutage: jest.fn(),
  noteExternalStatusStream: jest.fn(),
  receiveExternalFeedChanged: payload => ({ type: 'EXTERNAL_FEED', payload }),
  reconcileExternalFeedView: jest.fn(key => ({ type: 'RECONCILE_VIEW', key })),
  reconcileOpenExternalViews: jest.fn(() => ({ type: 'RECONCILE_OPEN' })),
  refreshExternalFeedCapability: jest.fn(() => ({ type: 'CAPABILITY' })),
  resumeExternalFeedViews: jest.fn(spec => ({ type: 'RESUME_FEEDS', spec })),
}));

const mockGet = jest.fn();

const HOME = '/api/v1/timelines/home';
const NOTIFICATIONS = '/api/v1/notifications';
const ANNOUNCEMENTS = '/api/v1/announcements';

const buildState = (baseUrl) => fromJS({
  meta: {
    streaming_api_base_url: baseUrl,
    access_token: 'token-1',
    locale: 'en',
  },
  settings: {
    notifications: {
      quickFilter: { active: 'all' },
    },
  },
  timelines: {},
  notifications: {
    isLoading: false,
    items: [],
    pendingItems: [],
  },
}).set('relationships', ImmutableMap()).set('statuses', ImmutableMap());

const flush = async () => {
  for (let index = 0; index < 20; index += 1) {
    // Let expand/fetch finally callbacks observe the settled promise.
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
};

describe('streaming fallback lifecycle', () => {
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

    require('../../locales').setLocale({ locale: 'en', messages: {} });

    return require('../streaming');
  };

  const count = (path) => mockGet.mock.calls.filter(call => call[0] === path).length;

  // getState is fixed, so TIMELINE_EXPAND_REQUEST does not set isLoading.
  // Deferred reconnect catch-up is covered with the real timelines reducer.
  const harness = (baseUrl = 'ws://example.test') => {
    const streaming = load();
    const WebSocketClient = require('@gamestdio/websocket').default;
    const actions = [];
    const state = buildState(baseUrl);
    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      actions.push(action);
      return action;
    };

    return { ...streaming, WebSocketClient, actions, dispatch, state };
  };

  const openSocket = (WebSocketClient) => {
    const client = WebSocketClient.clients[WebSocketClient.clients.length - 1];

    client.readyState = WebSocketClient.OPEN;
    client.onopen();

    return client;
  };

  const resolveAt = async (index, value = { status: 200, data: [], headers: {} }) => {
    pending[index].resolve(value);
    await flush();
  };

  const rejectAt = async (index, error) => {
    pending[index].reject(error);
    await flush();
  };

  it('only triggers direct recovery once on reconnect, not on initial or repeated open', () => {
    const { connectDirectStream, dispatch, WebSocketClient } = harness();
    const recover = jest.spyOn(require('../conversations'), 'recoverConversations').mockReturnValue({ type: 'RECOVER' });
    const close = dispatch(connectDirectStream());
    const client = openSocket(WebSocketClient);
    expect(recover).not.toHaveBeenCalled();
    client.onclose();
    client.onopen();
    client.onopen();
    expect(recover).toHaveBeenCalledTimes(1);
    close();
    recover.mockRestore();
  });

  it('does not poll while the socket stays open', () => {
    const { connectUserStream, WebSocketClient, dispatch } = harness();
    const stop = dispatch(connectUserStream());

    openSocket(WebSocketClient);
    jest.advanceTimersByTime(120000);

    expect(count(HOME)).toBe(0);
    expect(count(NOTIFICATIONS)).toBe(0);
    expect(count(ANNOUNCEMENTS)).toBe(0);
    stop();
    jest.advanceTimersByTime(120000);
    expect(count(HOME)).toBe(0);
  });

  it('runs one home, notification, announcement series and then one later poll', async () => {
    const { connectUserStream, WebSocketClient, dispatch } = harness();
    const feeds = require('../external_feeds');
    const stop = dispatch(connectUserStream());
    const client = openSocket(WebSocketClient);

    client.onclose();
    expect(count(HOME)).toBe(0);
    jest.advanceTimersByTime(1);
    expect(count(HOME)).toBe(1);
    expect(count(NOTIFICATIONS)).toBe(0);
    expect(feeds.resumeExternalFeedViews).toHaveBeenCalledTimes(1);

    await resolveAt(0);
    expect(count(NOTIFICATIONS)).toBe(1);
    expect(count(ANNOUNCEMENTS)).toBe(0);
    await resolveAt(1);
    expect(count(ANNOUNCEMENTS)).toBe(1);
    await resolveAt(2);

    jest.advanceTimersByTime(19999);
    expect(count(HOME)).toBe(1);
    jest.advanceTimersByTime(1);
    expect(count(HOME)).toBe(2);
    expect(feeds.resumeExternalFeedViews).toHaveBeenCalledTimes(2);
    stop();
  });

  it('does not let a second disconnect grow another series', () => {
    const { connectUserStream, WebSocketClient, dispatch } = harness();
    const stop = dispatch(connectUserStream());
    const client = openSocket(WebSocketClient);

    client.onclose();
    client.onclose();
    client.onclose();
    jest.advanceTimersByTime(1);

    expect(count(HOME)).toBe(1);
    jest.advanceTimersByTime(40000);
    expect(count(HOME)).toBe(1);
    stop();
  });

  it('drops the old timer when the socket returns before it fires and catch-up is finite', async () => {
    const { connectUserStream, WebSocketClient, dispatch, actions } = harness();
    const boosts = require('../external_boosts');
    const stop = dispatch(connectUserStream());
    const client = openSocket(WebSocketClient);

    client.onclose();
    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    await flush();

    expect(count(HOME)).toBe(1);
    expect(count(NOTIFICATIONS)).toBe(1);
    expect(count(ANNOUNCEMENTS)).toBe(0);
    await resolveAt(1);
    expect(count(ANNOUNCEMENTS)).toBe(1);
    await resolveAt(2);
    jest.advanceTimersByTime(120000);

    expect(count(HOME)).toBe(1);
    expect(count(NOTIFICATIONS)).toBe(1);
    expect(count(ANNOUNCEMENTS)).toBe(1);
    expect(boosts.reconcileHeldExternalBoosts).toHaveBeenCalledTimes(1);
    expect(actions.filter(action => action.type === 'TIMELINE_EXPAND_REQUEST')).toHaveLength(1);
    stop();
  });

  it('does not continue an in-flight home chain after reconnect', async () => {
    const { connectUserStream, WebSocketClient, dispatch } = harness();
    const stop = dispatch(connectUserStream());
    const client = openSocket(WebSocketClient);

    client.onclose();
    jest.advanceTimersByTime(1);
    expect(count(HOME)).toBe(1);
    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    await flush();
    expect(count(HOME)).toBe(2);
    expect(count(NOTIFICATIONS)).toBe(1);

    await resolveAt(0);
    expect(count(NOTIFICATIONS)).toBe(1);
    expect(count(ANNOUNCEMENTS)).toBe(0);
    await resolveAt(2);
    expect(count(ANNOUNCEMENTS)).toBe(1);
    await resolveAt(3);
    jest.advanceTimersByTime(120000);

    expect(count(NOTIFICATIONS)).toBe(1);
    expect(count(ANNOUNCEMENTS)).toBe(1);
    expect(count(HOME)).toBe(2);
    stop();
  });

  it('keeps the new disconnect timer when an older home callback finishes', async () => {
    const { connectUserStream, WebSocketClient, dispatch } = harness();
    const stop = dispatch(connectUserStream());
    const client = openSocket(WebSocketClient);

    client.onclose();
    jest.advanceTimersByTime(1);
    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    client.onclose();
    await flush();
    expect(count(HOME)).toBe(2);
    expect(count(NOTIFICATIONS)).toBe(0);

    await resolveAt(0);
    expect(count(NOTIFICATIONS)).toBe(0);
    await resolveAt(1);
    expect(count(NOTIFICATIONS)).toBe(0);
    expect(count(ANNOUNCEMENTS)).toBe(0);
    jest.advanceTimersByTime(1);
    expect(count(HOME)).toBe(3);
    await resolveAt(2);
    expect(count(NOTIFICATIONS)).toBe(1);
    expect(count(ANNOUNCEMENTS)).toBe(0);
    await resolveAt(3);
    expect(count(ANNOUNCEMENTS)).toBe(1);
    await resolveAt(4);
    jest.advanceTimersByTime(19999);
    expect(count(HOME)).toBe(3);
    jest.advanceTimersByTime(1);
    expect(count(HOME)).toBe(4);
    expect(count(NOTIFICATIONS)).toBe(1);
    stop();
  });

  it('cancels the series when the subscription closes during the request', async () => {
    const { connectUserStream, WebSocketClient, dispatch } = harness();
    const stop = dispatch(connectUserStream());
    const client = openSocket(WebSocketClient);

    client.onclose();
    jest.advanceTimersByTime(1);
    stop();
    stop();
    await resolveAt(0);
    jest.advanceTimersByTime(120000);

    expect(count(HOME)).toBe(1);
    expect(count(NOTIFICATIONS)).toBe(0);
    expect(count(ANNOUNCEMENTS)).toBe(0);
  });

  it('keeps notifications and announcements after a home 500, with one later timer', async () => {
    const { connectUserStream, WebSocketClient, dispatch } = harness();
    const stop = dispatch(connectUserStream());
    const client = openSocket(WebSocketClient);
    const failure = Object.assign(new Error('unavailable'), { response: { status: 500 } });

    client.onclose();
    jest.advanceTimersByTime(1);
    await rejectAt(0, failure);

    expect(count(HOME)).toBe(1);
    expect(count(NOTIFICATIONS)).toBe(1);
    expect(count(ANNOUNCEMENTS)).toBe(0);
    await resolveAt(1);
    expect(count(ANNOUNCEMENTS)).toBe(1);
    await resolveAt(2);
    jest.advanceTimersByTime(19999);
    expect(count(HOME)).toBe(1);
    jest.advanceTimersByTime(1);
    expect(count(HOME)).toBe(2);
    expect(count(NOTIFICATIONS)).toBe(1);
    stop();
  });

  it('stops the home chain at a 429 and retries once', async () => {
    const { connectUserStream, WebSocketClient, dispatch } = harness();
    const stop = dispatch(connectUserStream());
    const client = openSocket(WebSocketClient);
    const failure = Object.assign(new Error('limited'), { response: { status: 429 } });

    client.onclose();
    jest.advanceTimersByTime(1);
    await rejectAt(0, failure);
    jest.advanceTimersByTime(1);

    expect(count(HOME)).toBe(1);
    expect(count(NOTIFICATIONS)).toBe(0);
    expect(count(ANNOUNCEMENTS)).toBe(0);

    jest.advanceTimersByTime(20000);
    expect(count(HOME)).toBe(2);
    expect(count(NOTIFICATIONS)).toBe(0);
    await resolveAt(1);
    expect(count(NOTIFICATIONS)).toBe(1);
    stop();
  });

  it('continues to announcements after a notification 500 and stops that stage on 429', async () => {
    const { connectUserStream, WebSocketClient, dispatch } = harness();
    const failure = Object.assign(new Error('unavailable'), { response: { status: 500 } });
    const limited = Object.assign(new Error('limited'), { response: { status: 429 } });

    const failed = dispatch(connectUserStream());
    const failedClient = openSocket(WebSocketClient);

    failedClient.onclose();
    jest.advanceTimersByTime(1);
    await resolveAt(0);
    await rejectAt(1, failure);
    expect(count(ANNOUNCEMENTS)).toBe(1);
    await resolveAt(2);
    jest.advanceTimersByTime(19999);
    expect(count(HOME)).toBe(1);
    jest.advanceTimersByTime(1);
    expect(count(HOME)).toBe(2);
    failed();

    pending = [];
    mockGet.mockClear();
    const limitedStream = dispatch(connectUserStream());
    const limitedClient = openSocket(WebSocketClient);

    limitedClient.onclose();
    jest.advanceTimersByTime(1);
    await resolveAt(0);
    await rejectAt(1, limited);
    jest.advanceTimersByTime(1);
    expect(count(ANNOUNCEMENTS)).toBe(0);
    expect(count(HOME)).toBe(1);
    jest.advanceTimersByTime(20000);
    expect(count(HOME)).toBe(2);
    limitedStream();

    pending = [];
    mockGet.mockClear();
    const resumed = dispatch(connectUserStream());
    const resumedClient = openSocket(WebSocketClient);

    resumedClient.onclose();
    jest.advanceTimersByTime(1);
    await resolveAt(0);
    expect(count(NOTIFICATIONS)).toBe(1);
    resumedClient.readyState = WebSocketClient.OPEN;
    resumedClient.onopen();
    await resolveAt(1);
    jest.advanceTimersByTime(120000);
    expect(count(ANNOUNCEMENTS)).toBe(0);
    resumed();
  });

  it('does not keep polling a list that was closed, including across 100 open and close cycles', () => {
    const { connectListStream, WebSocketClient, dispatch } = harness();
    const listPath = (id) => `/api/v1/timelines/list/${id}`;

    for (let index = 0; index < 100; index += 1) {
      const stop = dispatch(connectListStream(index === 0 ? 'a' : 'b'));
      const client = openSocket(WebSocketClient);

      if (index % 2 === 0) {
        client.onclose();
      }

      stop();
      stop();
    }

    jest.advanceTimersByTime(120000);
    expect(count(listPath('a'))).toBe(0);
    expect(count(listPath('b'))).toBe(0);
    expect(count(HOME)).toBe(0);
  });

  it('lets a new list poll after the previous list was closed', () => {
    const { connectListStream, WebSocketClient, dispatch } = harness();
    const first = dispatch(connectListStream('a'));
    const client = openSocket(WebSocketClient);

    client.onclose();
    first();
    const second = dispatch(connectListStream('b'));

    client.onclose();
    jest.advanceTimersByTime(1);

    expect(count('/api/v1/timelines/list/a')).toBe(0);
    expect(count('/api/v1/timelines/list/b')).toBe(1);
    second();
    jest.advanceTimersByTime(120000);
    expect(count('/api/v1/timelines/list/b')).toBe(1);
  });

  it('does not take the shared list offline when only one of two columns closes', () => {
    const { connectListStream, WebSocketClient, dispatch, actions } = harness();
    const first = dispatch(connectListStream('4'));
    const second = dispatch(connectListStream('4'));

    openSocket(WebSocketClient);
    first();
    first();

    expect(actions.filter(action => action.type === 'TIMELINE_DISCONNECT')).toHaveLength(0);
    second();
    expect(actions.filter(action => action.type === 'TIMELINE_DISCONNECT' && action.timeline === 'list:4')).toHaveLength(1);
  });

  it('shows two live subscribers of one list each polling, which P1-D still has to budget', () => {
    const { connectListStream, WebSocketClient, dispatch, actions } = harness();
    const first = dispatch(connectListStream('4'));
    const second = dispatch(connectListStream('4'));
    const client = openSocket(WebSocketClient);

    client.onclose();
    jest.advanceTimersByTime(1);

    expect(count('/api/v1/timelines/list/4')).toBe(2);
    first();
    jest.advanceTimersByTime(20000);
    expect(count('/api/v1/timelines/list/4')).toBe(2);
    second();
    expect(actions.filter(action => action.type === 'TIMELINE_DISCONNECT' && action.timeline === 'list:4').length).toBeGreaterThan(0);
  });

  it('does not restart catch-up when the open event is delivered twice', () => {
    const { connectUserStream, WebSocketClient, dispatch, actions } = harness();
    const feeds = require('../external_feeds');
    const stop = dispatch(connectUserStream());
    const client = openSocket(WebSocketClient);

    client.onopen();
    jest.advanceTimersByTime(120000);

    expect(actions.filter(action => action.type === 'CAPABILITY')).toHaveLength(1);
    expect(actions.filter(action => action.type === 'RECONCILE_OPEN')).toHaveLength(1);
    expect(feeds.resumeExternalFeedViews).not.toHaveBeenCalled();
    expect(count(HOME)).toBe(0);
    stop();
  });

  it('does not repeat capability or reconcile when an event source opens twice', () => {
    const instances = [];

    function EventSource(url) {
      this.url = url;
      this.listeners = {};
      this.closed = false;
      instances.push(this);
    }

    EventSource.prototype.addEventListener = function addEventListener() {};
    EventSource.prototype.close = function close() {
      this.closed = true;
    };
    global.EventSource = EventSource;

    const { connectUserStream, dispatch, actions } = harness('https://example.test');
    const stop = dispatch(connectUserStream());
    const source = instances[0];

    source.onopen();
    source.onopen();
    jest.advanceTimersByTime(120000);

    expect(actions.filter(action => action.type === 'CAPABILITY')).toHaveLength(1);
    expect(actions.filter(action => action.type === 'RECONCILE_OPEN')).toHaveLength(1);
    expect(actions.filter(action => action.type === 'RECONCILE_BOOSTS')).toHaveLength(0);
    expect(count(HOME)).toBe(0);
    source.onerror();
    source.onopen();
    expect(actions.filter(action => action.type === 'CAPABILITY')).toHaveLength(2);
    expect(actions.filter(action => action.type === 'RECONCILE_BOOSTS')).toHaveLength(1);
    stop();
  });

  it('closes an event source during the home request without scheduling the rest', async () => {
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

    const { connectUserStream, dispatch } = harness('https://example.test');
    const stop = dispatch(connectUserStream());
    const source = instances[0];

    source.onopen();
    source.onerror();
    jest.advanceTimersByTime(1);
    expect(count(HOME)).toBe(1);
    stop();
    source.onerror();
    await resolveAt(0);
    jest.advanceTimersByTime(120000);

    expect(source.closed).toBe(true);
    expect(count(HOME)).toBe(1);
    expect(count(NOTIFICATIONS)).toBe(0);
    expect(count(ANNOUNCEMENTS)).toBe(0);
  });
});
