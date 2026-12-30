const originalSocket = window.WebSocket;
const originalFetch = window.fetch;
const settleRequests = () => new Promise(resolve => jest.requireActual('timers').setImmediate(resolve));
const origin = window.location.origin.replace(/^http/, 'ws');

describe.each(['canonical', 'additional'])('%s entrance Streaming recovery', entrance => {
  let marker, stream, session, clients, token, state, callbacks;

  function subscribe(handlers = callbacks) {
    return stream.connectStream('user', {}, () => handlers)(jest.fn(), () => state);
  }

  function open(client) {
    client.readyState = WebSocket.OPEN;
    client.onopen();
  }

  function drop(client, code = 1006) {
    client.readyState = WebSocket.CLOSED;
    client.onclose({ code });
  }

  beforeEach(() => {
    jest.useFakeTimers();
    jest.resetModules();
    jest.spyOn(Math, 'random').mockReturnValue(0.75);
    marker = document.createElement('meta');
    marker.name = 'web-ui-canonical-origin';
    marker.content = 'https://canonical.example';
    if (entrance === 'additional') document.head.append(marker);
    clients = [];
    window.WebSocket = class {

      constructor(url, protocol) {
        this.url = url;
        this.protocol = protocol;
        this.readyState = 0;
        this.send = jest.fn();
        this.close = jest.fn();
        clients.push(this);
      }

    };
    Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSED: 3 });
    token = 'viewer-token';
    state = { getIn: ([, key]) => key === 'access_token' ? token : origin };
    callbacks = { onConnect: jest.fn(), onDisconnect: jest.fn(), onReceive: jest.fn() };
    stream = require('../stream');
    session = require('../web_ui_session');
    if (entrance === 'canonical') {
      window.fetch = jest.fn().mockResolvedValue({ status: 200 });
      session.watchWebUISession(() => token, stream.stopWebUIStream);
    }
  });

  afterEach(() => {
    stream.stopWebUIStream();
    token = null;
    marker.remove();
    window.WebSocket = originalSocket;
    window.fetch = originalFetch;
    jest.restoreAllMocks();
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('bounds long outages, wakes once on network return and resets after open', async () => {
    subscribe();
    const other = { ...callbacks, onConnect: jest.fn(), onDisconnect: jest.fn() };
    const remove = subscribe(other);
    open(clients[0]);
    for (let i = 0; i < 50; i++) {
      drop(clients[i]);
      // Let the credential check clear its own timeout before advancing.
      await settleRequests();
      jest.advanceTimersToNextTimer();
      expect(clients).toHaveLength(i + 2);
    }
    expect(callbacks.onDisconnect).toHaveBeenCalledTimes(1);
    drop(clients[50]);
    jest.advanceTimersByTime(25000);
    expect(clients).toHaveLength(51);
    jest.advanceTimersByTime(5000);
    expect(clients).toHaveLength(52);
    drop(clients[51]);
    remove();
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('online'));
    jest.advanceTimersByTime(500);
    expect(clients).toHaveLength(53);
    const current = clients[52];
    expect(current.url).toBe(origin + '/api/v1/streaming/?');
    expect(current.protocol).toBe(token);
    open(current);
    expect(current.send).toHaveBeenCalledTimes(1);
    expect(current.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', stream: 'user' }));
    expect(callbacks.onConnect).toHaveBeenCalledTimes(2);
    expect(other.onConnect).toHaveBeenCalledTimes(1);
    clients[0].onmessage({ data: '{}' });
    clients[0].onclose({ code: 1006 });
    current.onmessage({ data: JSON.stringify({ stream: ['user'], event: 'update', payload: '{}' }) });
    expect(callbacks.onReceive).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('online'));
    jest.advanceTimersByTime(60000);
    expect(clients).toHaveLength(53);
    drop(current);
    jest.advanceTimersByTime(1000);
    expect(clients).toHaveLength(54);
  });

  it.each(['visible', 'pageshow'])('advances a pending retry on %s without duplicating a handshake', signal => {
    subscribe();
    drop(clients[0]);
    const wake = () => {
      if (signal === 'visible') {
        jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
      } else {
        window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      }
    };
    wake();
    jest.advanceTimersByTime(500);
    expect(clients).toHaveLength(2);
    wake();
    jest.advanceTimersByTime(1000);
    expect(clients).toHaveLength(2);
    jest.advanceTimersByTime(15000);
    expect(clients[1].close).toHaveBeenCalledTimes(1);
    drop(clients[1]);
    jest.advanceTimersByTime(500);
    expect(clients).toHaveLength(3);
  });

  it.each(['online', 'visible', 'pageshow'])('replaces an apparently open socket once on %s after offline', signal => {
    subscribe();
    const other = { ...callbacks, onConnect: jest.fn(), onDisconnect: jest.fn(), onReceive: jest.fn() };
    subscribe(other);
    const previous = clients[0];
    open(previous);
    window.dispatchEvent(new Event('offline'));
    jest.advanceTimersByTime(120000);
    expect(clients).toHaveLength(1);

    if (signal === 'visible') {
      jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
    } else if (signal === 'pageshow') {
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    } else {
      window.dispatchEvent(new Event('online'));
    }
    expect(previous.close).toHaveBeenCalledTimes(1);
    expect(callbacks.onDisconnect).toHaveBeenCalledTimes(1);
    expect(other.onDisconnect).toHaveBeenCalledTimes(1);

    // The previous transport may never report close, or report it late.
    window.dispatchEvent(new Event('online'));
    jest.advanceTimersByTime(500);
    expect(clients).toHaveLength(2);
    open(clients[1]);
    expect(clients[1].send).toHaveBeenCalledTimes(1);
    expect(callbacks.onConnect).toHaveBeenCalledTimes(2);
    expect(other.onConnect).toHaveBeenCalledTimes(2);
    const frame = { data: JSON.stringify({ stream: ['user'], event: 'update', payload: '{}' }) };
    previous.onmessage(frame);
    drop(previous);
    window.dispatchEvent(new Event('online'));
    clients[1].onmessage(frame);
    expect(callbacks.onReceive).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(60000);
    expect(callbacks.onDisconnect).toHaveBeenCalledTimes(1);
    expect(clients).toHaveLength(2);
  });

  it('forgets the offline signal if a replacement already opened', () => {
    subscribe();
    open(clients[0]);
    window.dispatchEvent(new Event('offline'));
    drop(clients[0]);
    jest.advanceTimersByTime(1000);
    open(clients[1]);
    window.dispatchEvent(new Event('online'));
    jest.advanceTimersByTime(60000);
    expect(clients[1].close).not.toHaveBeenCalled();
    expect(clients).toHaveLength(2);
  });

  it.each(['dispose', 'stop', 'changed token', 'application close'])('cannot restart an interrupted socket after %s', reason => {
    const dispose = subscribe();
    open(clients[0]);
    window.dispatchEvent(new Event('offline'));
    if (reason === 'dispose') dispose();
    if (reason === 'stop') stream.stopWebUIStream();
    if (reason === 'changed token') token = 'replacement';
    if (reason === 'application close') drop(clients[0], 4001);
    window.dispatchEvent(new Event('online'));
    jest.advanceTimersByTime(60000);
    expect(clients).toHaveLength(1);
  });

  it('consumes online during a handshake once and only on failure', () => {
    subscribe();
    window.dispatchEvent(new Event('online'));
    expect(clients).toHaveLength(1);
    drop(clients[0]);
    jest.advanceTimersByTime(500);
    expect(clients).toHaveLength(2);
    window.dispatchEvent(new Event('online'));
    open(clients[1]);
    drop(clients[1]);
    jest.advanceTimersByTime(500);
    expect(clients).toHaveLength(2);
    jest.advanceTimersByTime(500);
    expect(clients).toHaveLength(3);
  });

  it.each(['dispose', 'stop', 'changed token', 'application close'])('does not revive after %s', reason => {
    const dispose = subscribe();
    open(clients[0]);
    drop(clients[0], reason === 'application close' ? 4001 : 1006);
    if (reason === 'dispose') dispose();
    if (reason === 'stop') stream.stopWebUIStream();
    if (reason === 'changed token') token = 'replacement';
    window.dispatchEvent(new Event('online'));
    jest.advanceTimersByTime(60000);
    expect(clients).toHaveLength(1);
  });

  it('keeps fallback streams out of strict mode and closes them on lock', async () => {
    const originalSource = window.EventSource;
    const source = { close: jest.fn(), addEventListener: jest.fn() };
    window.EventSource = jest.fn(() => source);
    try {
      state = { getIn: ([, key]) => key === 'access_token' ? token : window.location.origin };
      if (entrance === 'additional') {
        expect(() => subscribe()).toThrow(TypeError);
        expect(window.EventSource).not.toHaveBeenCalled();
        return;
      }
      const dispose = subscribe();
      window.fetch.mockResolvedValue({ status: 401, json: async () => ({ error: 'Invalid access token' }) });
      source.onerror();
      await settleRequests();
      expect(session.sessionLocked()).toBe(true);
      expect(source.close).toHaveBeenCalledTimes(1);
      source.onopen();
      source.onerror();
      dispose();
      expect(callbacks.onConnect).not.toHaveBeenCalled();
      expect(callbacks.onDisconnect).toHaveBeenCalledTimes(1);
      expect(source.close).toHaveBeenCalledTimes(1);
    } finally {
      window.EventSource = originalSource;
    }
  });

  it('cancels pending work when the entrance rejects this session', async () => {
    window.fetch = jest.fn().mockResolvedValue({ status: 401, json: async () => ({ error: 'Invalid access token' }) });
    session.watchWebUISession(() => token, stream.stopWebUIStream);
    subscribe();
    open(clients[0]);
    const checked = session.checkWebUISession();
    drop(clients[0]);
    await checked;
    expect(session.sessionLocked()).toBe(true);
    window.dispatchEvent(new Event('online'));
    jest.advanceTimersByTime(60000);
    expect(clients).toHaveLength(1);
  });
});
