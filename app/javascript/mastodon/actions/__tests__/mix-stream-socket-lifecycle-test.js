import { fromJS } from 'immutable';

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

jest.mock('../importer', () => ({
  importFetchedStatuses: () => ({ type: 'IMPORT_STATUSES' }),
  importFetchedAccounts: () => ({ type: 'IMPORT_ACCOUNTS' }),
  importFilters: () => ({ type: 'IMPORT_FILTERS' }),
}));

jest.mock('../../api', () => ({
  __esModule: true,
  default: () => ({
    get: () => Promise.resolve({ status: 200, data: [], headers: {} }),
    post: () => Promise.resolve({ status: 200, data: { outcome: 'complete', results: [] } }),
  }),
  getLinks: () => ({ refs: [] }),
}));

const mix = fromJS({
  id: 'mix-1',
  version: 1,
  title: 'Desk',
  sources: [
    { type: 'public', params: {} },
    { type: 'list', id: '4', params: {} },
  ],
});

const patchIntl = () => {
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
};

describe('mix streams on the shared socket', () => {
  beforeEach(() => {
    jest.resetModules();
    const WebSocketClient = require('@gamestdio/websocket').default;

    WebSocketClient.clients.length = 0;
    patchIntl();
  });

  const load = () => {
    patchIntl();

    const mixTimelines = require('../../reducers/mix_timelines').default;
    const { MIX_TIMELINE_OPEN } = require('../mix_timelines');
    const { closeMixStream, openMixStream, resetMixStreams } = require('../mix_streaming');
    const { resolveStream } = require('../../mix/stream_adapters');
    const WebSocketClient = require('@gamestdio/websocket').default;

    return { mixTimelines, MIX_TIMELINE_OPEN, closeMixStream, openMixStream, resetMixStreams, resolveStream, WebSocketClient };
  };

  const harness = (loaded) => {
    let state = fromJS({
      meta: {
        streaming_api_base_url: 'ws://example.test',
        access_token: 'token-1',
      },
      settings: { mixes: [mix] },
      timelines: { home: { items: ['existing'] } },
      statuses: {},
      relationships: {},
      mix_timelines: {},
    });
    const sent = [];
    const dispatch = (action) => {
      if (typeof action === 'function') {
        return action(dispatch, () => state);
      }

      sent.push(action);

      if (action.type && action.type.indexOf('MIX_') === 0) {
        state = state.set('mix_timelines', loaded.mixTimelines(state.get('mix_timelines'), action));
      }

      return action;
    };

    const openColumn = (columnKey, sessionId) => {
      const sources = [
        { type: 'public', params: {} },
        { type: 'list', id: '4', params: {} },
      ];
      const resolved = sources.map(source => loaded.resolveStream(source));

      dispatch({
        type: loaded.MIX_TIMELINE_OPEN,
        columnKey,
        mixId: 'mix-1',
        definitionFingerprint: resolved.map(source => source.key).join('\n'),
        sessionId,
        sources: resolved.map(source => ({ key: source.key, descriptor: source.source })),
      });
    };

    return { dispatch, sent, openColumn, getState: () => state };
  };

  it('keeps the other column when one mix column unsubscribes on the real socket', () => {
    const loaded = load();
    const { dispatch, sent, openColumn } = harness(loaded);
    const { WebSocketClient } = loaded;

    openColumn('column:a', 1);
    openColumn('column:b', 2);
    dispatch(loaded.openMixStream('column:a', mix));
    dispatch(loaded.openMixStream('column:b', mix));

    const client = WebSocketClient.clients[0];

    expect(WebSocketClient.clients).toHaveLength(1);
    client.readyState = WebSocketClient.OPEN;
    client.onopen();

    const subscribes = client.sent.filter(frame => frame.type === 'subscribe').map(frame => frame.stream).sort();

    expect(subscribes).toEqual(['list', 'public:bot']);
    expect(sent.filter(action => action.type === 'MIX_STREAM_CONNECT')).toHaveLength(4);

    dispatch(loaded.closeMixStream('column:a'));
    expect(sent.filter(action => action.type === 'MIX_STREAM_DISCONNECT')).toHaveLength(0);
    expect(client.sent.filter(frame => frame.type === 'unsubscribe')).toHaveLength(0);
    expect(client.closed).toBe(false);

    client.onmessage({
      data: JSON.stringify({
        stream: ['public:bot'],
        event: 'update',
        payload: JSON.stringify({ id: '900', account: { id: '2' }, visibility: 'public' }),
      }),
    });

    const statusActions = sent.filter(action => action.type === 'MIX_STREAM_STATUS');

    expect(statusActions.map(action => action.columnKey)).toEqual(['column:b']);
    expect(statusActions[0].id).toBe('900');

    client.readyState = WebSocketClient.CLOSED;
    client.onclose();
    expect(sent.filter(action => action.type === 'MIX_STREAM_DISCONNECT' && action.columnKey === 'column:b').length).toBeGreaterThan(0);
    expect(sent.filter(action => action.type === 'MIX_STREAM_DISCONNECT' && action.columnKey === 'column:a')).toHaveLength(0);

    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    expect(sent.filter(action => action.type === 'MIX_STREAM_CONNECT' && action.columnKey === 'column:b').length).toBeGreaterThan(2);
    expect(sent.filter(action => action.type === 'MIX_STREAM_CONNECT' && action.columnKey === 'column:a')).toHaveLength(2);

    dispatch(loaded.closeMixStream('column:b'));
    dispatch(loaded.closeMixStream('column:b'));
    expect(client.sent.filter(frame => frame.type === 'unsubscribe')).toHaveLength(2);
    loaded.resetMixStreams();
  });
});
