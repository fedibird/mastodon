import { Map as ImmutableMap } from 'immutable';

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

const stateFor = (baseUrl) => ImmutableMap({
  meta: ImmutableMap({
    streaming_api_base_url: baseUrl,
    access_token: 'token-1',
  }),
});

const dispatchWith = (baseUrl) => {
  const dispatch = (action) => {
    if (typeof action === 'function') {
      return action(dispatch, () => stateFor(baseUrl));
    }

    return action;
  };

  return dispatch;
};

const handlersFor = (log, name) => () => ({
  onConnect() {
    log.push(`${name}:connect`);
  },
  onDisconnect() {
    log.push(`${name}:disconnect`);
  },
  onDispose() {
    log.push(`${name}:dispose`);
  },
  onReceive(data) {
    log.push(`${name}:receive:${data.event}`);
  },
});

const frames = (client, type, stream) => client.sent.filter(frame => frame.type === type && frame.stream === stream);

describe('shared socket subscription lifecycle', () => {
  beforeEach(() => {
    jest.resetModules();
    const WebSocketClient = require('@gamestdio/websocket').default;

    WebSocketClient.clients.length = 0;
  });

  const load = () => require('../stream');

  const open = (baseUrl = 'ws://example.test') => {
    const { connectStream } = load();
    const WebSocketClient = require('@gamestdio/websocket').default;
    const log = [];
    const dispatch = dispatchWith(baseUrl);

    return { connectStream, WebSocketClient, log, dispatch };
  };

  it('does not turn an explicit unsubscribe into a transport disconnect', () => {
    const { connectStream, WebSocketClient, log, dispatch } = open();
    const stopUser = dispatch(connectStream('user', {}, handlersFor(log, 'user')));
    const stopPreferences = dispatch(connectStream('user:preferences', {}, handlersFor(log, 'preferences')));
    const client = WebSocketClient.clients[0];

    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    stopPreferences();
    stopPreferences();

    expect(log.filter(entry => entry.startsWith('preferences:'))).toEqual(['preferences:connect', 'preferences:dispose']);
    expect(log.filter(entry => entry.startsWith('user:'))).toEqual(['user:connect']);
    expect(frames(client, 'unsubscribe', 'user:preferences')).toHaveLength(1);
    expect(frames(client, 'unsubscribe', 'user')).toHaveLength(0);
    expect(client.closed).toBe(false);

    client.onmessage({
      data: JSON.stringify({ stream: ['user'], event: 'update', payload: '{}' }),
    });
    client.onmessage({
      data: JSON.stringify({ stream: ['user:preferences'], event: 'preferences_changed', payload: '{}' }),
    });
    client.onclose();

    expect(log).toContain('user:receive:update');
    expect(log).not.toContain('preferences:receive:preferences_changed');
    expect(log).toContain('user:disconnect');
    expect(log.filter(entry => entry === 'preferences:disconnect')).toHaveLength(0);
    expect(typeof stopUser).toBe('function');
  });

  it('keeps another subscriber of the same channel when one column closes', () => {
    const { connectStream, WebSocketClient, log, dispatch } = open();
    const stopA = dispatch(connectStream('list', { list: '4' }, handlersFor(log, 'a')));
    const stopB = dispatch(connectStream('list', { list: '4' }, handlersFor(log, 'b')));
    const client = WebSocketClient.clients[0];

    expect(WebSocketClient.clients).toHaveLength(1);
    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    expect(frames(client, 'subscribe', 'list')).toHaveLength(1);

    stopA();
    client.onmessage({
      data: JSON.stringify({ stream: ['list', '4'], event: 'update', payload: '{"id":"1"}' }),
    });

    expect(frames(client, 'unsubscribe', 'list')).toHaveLength(0);
    expect(log).toContain('b:receive:update');
    expect(log).not.toContain('a:receive:update');
    expect(log).not.toContain('a:disconnect');
    expect(log).toContain('a:dispose');

    stopB();
    expect(frames(client, 'unsubscribe', 'list')).toHaveLength(1);
    expect(client.closed).toBe(false);
    expect(log.filter(entry => entry === 'b:disconnect')).toHaveLength(0);

    const stopC = dispatch(connectStream('list', { list: '4' }, handlersFor(log, 'c')));

    expect(WebSocketClient.clients).toHaveLength(1);
    expect(frames(client, 'subscribe', 'list')).toHaveLength(2);
    expect(log).toContain('c:connect');
    stopC();
  });

  it('notifies every live channel on one socket and ignores a disposed mix channel', () => {
    const { connectStream, WebSocketClient, log, dispatch } = open();
    const stopUser = dispatch(connectStream('user', {}, handlersFor(log, 'user')));
    const stopPreferences = dispatch(connectStream('user:preferences', {}, handlersFor(log, 'preferences')));
    const stopList = dispatch(connectStream('list', { list: '9' }, handlersFor(log, 'list')));
    const stopMix = dispatch(connectStream('public:bot', {}, handlersFor(log, 'mix')));
    const client = WebSocketClient.clients[0];

    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    expect(client.sent.filter(frame => frame.type === 'subscribe').map(frame => frame.stream).sort()).toEqual([
      'list',
      'public:bot',
      'user',
      'user:preferences',
    ]);

    stopMix();
    client.onclose();

    expect(log.filter(entry => entry.endsWith(':disconnect')).sort()).toEqual([
      'list:disconnect',
      'preferences:disconnect',
      'user:disconnect',
    ]);
    expect(log).not.toContain('mix:disconnect');
    expect(log).toContain('mix:dispose');

    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    expect(log.filter(entry => entry === 'mix:connect')).toHaveLength(1);
    expect(log.filter(entry => entry === 'user:connect')).toHaveLength(2);
    expect(frames(client, 'subscribe', 'public:bot')).toHaveLength(1);

    stopUser();
    stopPreferences();
    stopList();
  });

  it('opens and closes a list subscription 100 times without a transport disconnect', () => {
    const { connectStream, WebSocketClient, log, dispatch } = open();
    let client;

    for (let index = 0; index < 100; index += 1) {
      const stop = dispatch(connectStream('list', { list: String(index % 3) }, handlersFor(log, `list${index}`)));

      client = WebSocketClient.clients[0];
      client.readyState = WebSocketClient.OPEN;

      if (index === 0) {
        client.onopen();
      }

      stop();
      stop();
    }

    expect(WebSocketClient.clients).toHaveLength(1);
    expect(client.closed).toBe(false);
    expect(log.filter(entry => entry.endsWith(':disconnect'))).toHaveLength(0);
    expect(log.filter(entry => entry.endsWith(':dispose'))).toHaveLength(100);
    expect(client.sent.filter(frame => frame.type === 'subscribe')).toHaveLength(100);
    expect(client.sent.filter(frame => frame.type === 'unsubscribe')).toHaveLength(100);
  });

  it('delivers one frame to the subscriptions that are still live when one disposes during receive', () => {
    const { connectStream, WebSocketClient, log, dispatch } = open();
    let stopA;
    let stopB;

    stopA = dispatch(connectStream('user', {}, () => ({
      onConnect() {},
      onDisconnect() {},
      onReceive() {
        stopA();
      },
    })));
    stopB = dispatch(connectStream('user', {}, handlersFor(log, 'b')));
    const client = WebSocketClient.clients[0];

    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    client.onmessage({
      data: JSON.stringify({ stream: ['user'], event: 'update', payload: '{"id":"1"}' }),
    });

    expect(log.filter(entry => entry === 'b:receive:update')).toEqual(['b:receive:update']);
    expect(frames(client, 'unsubscribe', 'user')).toHaveLength(0);
    stopB();
  });

  it('does not deliver a frame to a subscription removed by an earlier receiver', () => {
    const { connectStream, WebSocketClient, log, dispatch } = open();
    let stopB;

    const stopA = dispatch(connectStream('user', {}, () => ({
      onConnect() {},
      onDisconnect() {},
      onReceive() {
        stopB();
      },
    })));
    stopB = dispatch(connectStream('user', {}, handlersFor(log, 'b')));
    const client = WebSocketClient.clients[0];

    client.readyState = WebSocketClient.OPEN;
    client.onopen();
    client.onmessage({
      data: JSON.stringify({ stream: ['user'], event: 'update', payload: '{"id":"1"}' }),
    });

    expect(log.filter(entry => entry === 'b:receive:update')).toHaveLength(0);
    expect(log).toContain('b:dispose');
    expect(frames(client, 'unsubscribe', 'user')).toHaveLength(0);
    stopA();
  });

  it('reuses one socket across 100 short disconnect and reconnect cycles', () => {
    const { connectStream, WebSocketClient, log, dispatch } = open();
    const stop = dispatch(connectStream('user', {}, handlersFor(log, 'user')));
    const client = WebSocketClient.clients[0];

    client.readyState = WebSocketClient.OPEN;
    client.onopen();

    for (let index = 0; index < 100; index += 1) {
      client.readyState = WebSocketClient.CLOSED;
      client.onclose();
      client.readyState = WebSocketClient.OPEN;
      client.onopen();
    }

    expect(WebSocketClient.clients).toHaveLength(1);
    expect(log.filter(entry => entry === 'user:disconnect')).toHaveLength(100);
    expect(log.filter(entry => entry === 'user:connect')).toHaveLength(101);
    expect(frames(client, 'subscribe', 'user')).toHaveLength(101);
    stop();
    expect(log.filter(entry => entry === 'user:disconnect')).toHaveLength(100);
    expect(frames(client, 'unsubscribe', 'user')).toHaveLength(1);
  });
});

describe('event source subscription lifecycle', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  const installEventSource = () => {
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

    return instances;
  };

  it('treats close as disposal and a later error as a closed source', () => {
    const instances = installEventSource();
    const { connectStream } = require('../stream');
    const log = [];
    const dispatch = dispatchWith('https://example.test');
    const stop = dispatch(connectStream('user', {}, handlersFor(log, 'user')));
    const source = instances[0];

    source.onopen();
    source.onerror();
    expect(log).toEqual(['user:connect', 'user:disconnect']);

    stop();
    expect(source.closed).toBe(true);
    expect(log).toEqual(['user:connect', 'user:disconnect', 'user:dispose']);

    source.onerror();
    source.onopen();
    source.listeners.update({ type: 'update', data: '{}' });
    stop();

    expect(log).toEqual(['user:connect', 'user:disconnect', 'user:dispose']);
  });

  it('closes 100 event sources without reporting another disconnect', () => {
    const instances = installEventSource();
    const { connectStream } = require('../stream');
    const log = [];
    const dispatch = dispatchWith('https://example.test');

    for (let index = 0; index < 100; index += 1) {
      const stop = dispatch(connectStream('list', { list: '4' }, handlersFor(log, 'list')));
      const source = instances[index];

      source.onopen();
      stop();
      source.onerror();
      stop();
    }

    expect(instances).toHaveLength(100);
    expect(instances.every(source => source.closed)).toBe(true);
    expect(log.filter(entry => entry === 'list:disconnect')).toHaveLength(0);
    expect(log.filter(entry => entry === 'list:dispose')).toHaveLength(100);
  });
});
