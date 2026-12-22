const originalSocket = window.WebSocket;
const originalFetch = window.fetch;
const origin = window.location.origin.replace(/^http/, 'ws');

describe('verified entrance Streaming recovery', () => {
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
    document.head.append(marker);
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

  it('bounds long outages, wakes once on network return and resets after open', () => {
    subscribe();
    const other = { ...callbacks, onConnect: jest.fn(), onDisconnect: jest.fn() };
    const remove = subscribe(other);
    open(clients[0]);
    for (let i = 0; i < 50; i++) {
      drop(clients[i]);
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
