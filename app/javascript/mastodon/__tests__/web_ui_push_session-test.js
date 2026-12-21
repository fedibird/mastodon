jest.mock('../api', () => jest.fn());
jest.mock('../initial_state', () => ({ me: '1' }));
jest.mock('../web_ui_session', () => ({ sessionLocked: jest.fn() }));
jest.mock('../web_ui_origin', () => ({ strictWebUI: true }));

describe('Push registration on an additional entrance', () => {
  let registration, run, isLocked, post, key;
  const original = ['PushManager', 'PushSubscription'].map(name => Object.getOwnPropertyDescriptor(window, name));
  const worker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');

  beforeEach(() => {
    jest.resetModules();
    key = document.createElement('meta');
    key.name = 'applicationServerKey';
    key.content = 'AQID';
    document.head.append(key);
    window.PushManager = class {};
    window.PushSubscription = class {

      getKey() {}

    };
    registration = { pushManager: { getSubscription: jest.fn().mockResolvedValue(null), subscribe: jest.fn().mockResolvedValue({}) } };
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve(registration) } });
    isLocked = require('../web_ui_session').sessionLocked.mockReturnValue(false);
    post = jest.fn();
    require('../api').mockReturnValue({ post });
    const { register } = require('../actions/push_notifications/registerer');
    run = dispatch => register()(dispatch, () => ({ getIn: () => undefined }));
  });

  afterEach(() => {
    key.remove();
    jest.restoreAllMocks();
    ['PushManager', 'PushSubscription'].forEach((name, i) => {
      if (original[i]) Object.defineProperty(window, name, original[i]);
      else delete window[name];
    });
    if (worker) Object.defineProperty(navigator, 'serviceWorker', worker);
    else delete navigator.serviceWorker;
  });

  it('does not clear shared settings or unsubscribe a new login after HTTP 401', async () => {
    const remove = jest.spyOn(require('../settings').pushNotificationsSetting, 'remove');
    post.mockRejectedValue({ response: { status: 401 } });
    await run(jest.fn());
    expect(post).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    expect(registration.pushManager.getSubscription).toHaveBeenCalledTimes(1);
  });

  it('does not unsubscribe after the session ended during subscription lookup', async () => {
    const unsubscribe = jest.fn();
    registration.pushManager.getSubscription.mockImplementation(() => {
      isLocked.mockReturnValue(true);
      return Promise.resolve({ unsubscribe, options: { applicationServerKey: new Uint8Array([1]) } });
    });
    await run(jest.fn());
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('ignores an earlier login’s late success', async () => {
    const set = jest.spyOn(require('../settings').pushNotificationsSetting, 'set');
    post.mockImplementation(() => {
      isLocked.mockReturnValue(true);
      return Promise.resolve({ data: { alerts: {} } });
    });
    await run(jest.fn());
    expect(post).toHaveBeenCalledTimes(1);
    expect(set).not.toHaveBeenCalled();
  });
});
