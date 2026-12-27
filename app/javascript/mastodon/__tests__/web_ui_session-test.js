const originalFetch = window.fetch;
const rejection = () => ({ status: 401, json: async () => ({ error: 'Invalid access token' }) });

describe.each(['canonical', 'additional'])('%s WebUI session', entrance => {
  let marker, token, lock, check, session;

  beforeEach(() => {
    jest.resetModules();
    jest.useFakeTimers();
    marker = document.createElement('meta');
    marker.name = 'web-ui-canonical-origin';
    marker.content = 'https://canonical.example';
    if (entrance === 'additional') document.head.append(marker);
    window.fetch = jest.fn().mockResolvedValue(rejection());
    token = 'test-credential';
    lock = jest.fn();
  });

  const start = () => {
    session = require('../web_ui_session');
    session.watchWebUISession(() => token, lock);
    check = session.checkWebUISession;
  };

  afterEach(() => {
    token = null;
    marker.remove();
    window.fetch = originalFetch;
    jest.restoreAllMocks();
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('leaves anonymous documents alone', async () => {
    token = null;
    start();
    await check();
    expect(window.fetch).not.toHaveBeenCalled();
  });

  it('verifies only on demand, coalesces signals and locks exactly once', async () => {
    start();
    expect(window.fetch).not.toHaveBeenCalled();
    await Promise.all([check(), check()]);
    await check();
    expect(window.fetch).toHaveBeenCalledTimes(1);
    expect(window.fetch).toHaveBeenCalledWith(window.location.origin + '/api/v1/accounts/verify_credentials', expect.objectContaining({
      mode: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: expect.objectContaining({ Authorization: 'Bearer test-credential' }),
    }));
    expect(lock).toHaveBeenCalledTimes(1);
    expect(session.sessionLocked()).toBe(true);
  });

  it.each([200, 403, 404, 429, 503])('does not lock on HTTP %i', async status => {
    start();
    window.fetch.mockResolvedValue({ status });
    await check();
    expect(lock).not.toHaveBeenCalled();
  });

  it('ignores network failures and unrelated 401s', async () => {
    start();
    let now = 10000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    window.fetch.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ status: 401, json: async () => ({ error: 'other' }) })
      .mockResolvedValueOnce({ status: 401, json: () => Promise.reject(new Error('not JSON')) });
    for (let i = 0; i < 3; i++) {
      await check();
      expect(lock).not.toHaveBeenCalled();
      now += 11000;
    }
    expect(window.fetch).toHaveBeenCalledTimes(3);
    await check();
    expect(lock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Bearer realm="Doorkeeper", error="invalid_token", error_description="アクセストークンが無効です"', 'アクセストークンが無効です', true],
    ['Bearer realm="Doorkeeper", error="invalid_token"', 'The access token is invalid', true],
    ['Bearer realm="Doorkeeper", error="invalid_token"', undefined, false],
    ['Bearer realm="Doorkeeper", error="invalid_scope"', 'other', false],
    ['Basic realm="Proxy", error="invalid_token"', 'other', false],
  ])('checks the challenge and JSON error for %s (%s)', async (challenge, error, expired) => {
    start();
    window.fetch.mockResolvedValue({
      status: 401,
      headers: { get: name => name === 'WWW-Authenticate' ? challenge : null },
      json: async () => ({ error }),
    });
    await check();
    expect(session.sessionLocked()).toBe(expired);
  });

  it('discards a late rejection when the viewer changes', async () => {
    start();
    const pending = check();
    token = 'new-credential';
    await pending;
    expect(lock).not.toHaveBeenCalled();
  });

  it('checks on a 401 from Axios, keeps the rejection, and blocks later requests', async () => {
    start();
    const client = require('../api').default(() => ({ getIn: () => token }));
    const failure = { response: { status: 401 } };
    const adapter = jest.fn().mockRejectedValue(failure);
    await expect(client.get('/api/v1/notifications', { adapter })).rejects.toBe(failure);
    expect(lock).toHaveBeenCalledTimes(1);
    await expect(client.post('/api/v1/statuses', {}, { adapter })).rejects.toBeDefined();
    expect(adapter).toHaveBeenCalledTimes(1);
  });

  it('removes old content and portals without navigating or posting', () => {
    const url = location.href;
    const before = document.title;
    const state = document.createElement('script');
    state.id = 'initial-state';
    state.type = 'application/json';
    state.textContent = '{"viewer":"private"}';
    document.head.append(state);
    document.body.innerHTML = '<div id="mastodon">private</div><div role="dialog">sensitive</div>';
    const { showSessionLock } = require('../session_lock');
    showSessionLock({ 'session_lock.sign_in': '再ログイン' });
    expect(document.getElementById('initial-state')).toBeNull();
    expect(document.body.textContent).not.toMatch(/private|sensitive/);
    expect(location.href).toBe(url);
    expect(document.activeElement).toBe(document.querySelector('main'));
    const link = document.querySelector('a');
    expect(link.href).toBe(location.origin + '/auth/sign_in');
    expect(link.textContent).toBe('再ログイン');
    expect(window.fetch).not.toHaveBeenCalled();
    document.body.replaceChildren();
    document.title = before;
  });
});
