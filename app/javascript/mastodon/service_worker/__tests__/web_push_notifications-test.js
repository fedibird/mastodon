/** @jest-environment node */

jest.mock('../web_push_locales', () => ({
  en: { 'notification.mention': 'New mention', 'notification.follow': '', 'status.show_more': 'More', 'status.reblog': 'Boost', 'status.favourite': 'Favourite' },
}));

const origin = 'https://one.web.example';
const signed = 'https://cdn.example/object?X-Amz-Signature=a%2FB%3D&k=1&k=2';
const web_ui = { origin, entrances: ['web.example', 'two.web.example'], dedicated: ['https://cdn.example'] };
const payload = { access_token: 'test', notification_id: '42', preferred_locale: 'en', icon: 'https://web.example/system/avatar', web_ui };
const events = {};
const showNotification = jest.fn();
const originalFetch = global.fetch;
const originalSelf = global.self;

const dispatch = async (event, data) => {
  let task;
  events[event]({ ...data, waitUntil: promise => {
    task = promise;
  } });
  await task;
};
const push = value => dispatch('push', { data: { json: () => value } });
const click = (data, action) => dispatch('notificationclick', { notification: { data, close: jest.fn() }, action });

beforeEach(() => {
  jest.resetModules();
  showNotification.mockReset();
  global.fetch = jest.fn();
  global.self = {
    location: new URL(origin + '/sw.js?entrance=1'),
    addEventListener: (name, callback) => {
      events[name] = callback;
    },
    registration: { getNotifications: async () => [], showNotification },
    clients: { matchAll: async () => [], openWindow: jest.fn() },
  };
  require('../web_push_notifications');
});

afterEach(() => {
  global.fetch = originalFetch;
  global.self = originalSelf;
});

it('does not use a missing or foreign binding even for fallback', async () => {
  await push({ ...payload, web_ui: undefined });
  await push({ ...payload, web_ui: { ...web_ui, origin: 'https://two.web.example' } });
  expect(fetch).not.toHaveBeenCalled();
  expect(showNotification).not.toHaveBeenCalled();
});

it('projects visible and hidden images and preserves signed bytes without a bearer fetch', async () => {
  for (const sensitive of [true, false]) {
    const status = { id: '24', content: 'message', sensitive, media_attachments: [{ preview_url: signed }] };
    const account = { display_name: 'Name', avatar_static: 'https://two.web.example/system/avatar?123' };
    fetch.mockResolvedValue({ ok: true, json: async () => ({ type: 'mention', id: '42', account, status }) });
    await push(payload);
    const options = showNotification.mock.calls.pop()[1];
    expect(options.icon).toBe(origin + '/system/avatar?123');
    expect(options.image).toBe(sensitive ? undefined : signed);
    if (sensitive) {
      expect(options.data.hiddenImage).toBeUndefined();
      expect(options.data.hiddenBody).toBeUndefined();
      fetch.mockResolvedValueOnce({ ok: false, status: 401 });
      await click(options.data, 'expand');
      expect(showNotification).not.toHaveBeenCalled();
      await click(options.data, 'expand');
      expect(showNotification.mock.calls.pop()[1].image).toBe(signed);
    }
    await click(options.data);
    expect(self.clients.openWindow).toHaveBeenCalledWith(origin + '/web/statuses/24');
  }
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(fetch).toHaveBeenCalledWith(origin + '/api/v1/notifications/42', expect.objectContaining({
    mode: 'same-origin', redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer test' }),
  }));
});

it('never replays a delayed payload after denial or offline and refuses to navigate away', async () => {
  for (const status of [401, 403, 404]) {
    fetch.mockResolvedValueOnce({ ok: false, status });
    await push(payload);
  }
  fetch.mockRejectedValueOnce(new Error('offline'));
  await push(payload);
  expect(showNotification).not.toHaveBeenCalled();
  await click({ url: '//two.web.example/web/notifications' });
  await click({ url: '/auth/sign_in' });
  expect(self.clients.openWindow).not.toHaveBeenCalled();
});

it('keeps legacy fallback on the canonical worker', async () => {
  jest.resetModules();
  self.location = new URL('https://web.example/sw.js');
  require('../web_push_notifications');
  fetch.mockRejectedValueOnce(new Error('offline'));
  await push({ ...payload, web_ui: undefined });
  expect(showNotification.mock.calls[0][1].icon).toBe(payload.icon);
});

it('shows authorized notifications with missing translations even on compact payloads', async () => {
  const account = { display_name: 'Name', avatar_static: 'https://unlisted.example/a' };
  fetch.mockResolvedValue({ ok: true, json: async () => ({ type: 'admin.report', id: '42', account }) });
  await push({ ...payload, title: 'Report' });
  await push(payload);
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ type: 'follow', id: '43', account }) });
  await push({ ...payload, title: 'Follow' });
  expect(showNotification.mock.calls.map(([title]) => title)).toEqual(['Report', 'Name', 'Follow']);
  expect(showNotification.mock.calls[0][1].icon).toBeUndefined();
});
