import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { install } from '../../../config/vite/offline_runtime.mjs';

// Playwright's waitForFunction treats a Promise as truthy before it resolves.
// Poll the resolved value for asynchronous Cache Storage and registration checks.
export async function waitForWorkerCondition(page, predicate, arg) {
  const deadline = Date.now() + 15000;
  while (!await page.evaluate(predicate, arg)) {
    assert(Date.now() < deadline, 'Timed out waiting for ' + predicate);
    await delay(50);
  }
}

// Only the loopback fixture server calls this. The API and token are synthetic.
export function notificationApi(req, res, path) {
  if (req.headers.authorization !== 'Bearer fixture') return res.writeHead(401).end();
  if (path.startsWith('/api/v1/statuses/')) {
    if (req.method !== 'POST' || !['/api/v1/statuses/900/favourite', '/api/v1/statuses/900/reblog'].includes(path)) {
      return res.writeHead(404).end();
    }
    return res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end('{"id":"900"}');
  }
  if (req.method !== 'GET') return res.writeHead(405).end();
  const id = path.split('/').pop();
  if (id === '53') return res.writeHead(503, { 'Cache-Control': 'no-store' }).end();
  if (id !== '51' && id !== '52') return res.writeHead(404).end();

  return res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify({
    id,
    type: 'mention',
    account: { id: '8', display_name: 'Alice', avatar_static: '/badge.png' },
    status: {
      id: '900',
      content: '<p>hello &amp; hi</p>',
      spoiler_text: id === '52' ? 'Content warning' : '',
      sensitive: id === '52',
      media_attachments: id === '52' ? [{ preview_url: '/private.png' }] : [],
    },
  }));
}

async function pushRegistration(session, origin) {
  const registered = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('No root registration')), 10000);
    session.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
      const root = registrations.find(r => !r.isDeleted && r.scopeURL === origin + '/');
      if (root) {
        clearTimeout(timeout);
        resolve(root.registrationId);
      }
    });
  });
  const [id] = await Promise.all([registered, session.send('ServiceWorker.enable')]);
  return id;
}

async function checkPush(page, session, origin) {
  const apiResponses = [];
  page.context().on('response', response => {
    if (response.url().startsWith(origin + '/api/')) {
      apiResponses.push([new URL(response.url()).pathname, response.status()]);
    }
  });
  const registrationId = await pushRegistration(session, origin);
  const workers = page.context().serviceWorkers();
  assert.equal(workers.length, 1);
  assert.equal(workers[0].url(), origin + '/sw.js');

  // Headless Chrome cannot display system notifications. Intercept only the
  // notification UI and expose a small projection, never the payload or token.
  await workers[0].evaluate(() => {
    // Keep the full notification inside the worker. Synthetic events do not
    // grant user activation, so only exercise actions that need no window.
    let notification;
    self.clickAction = async action => {
      const event = new Event('notificationclick');
      const pending = [];
      Object.assign(event, { action, notification, waitUntil: task => pending.push(task) });
      self.dispatchEvent(event);
      if (!pending.length) throw new Error('Missing notificationclick handler');
      await Promise.all(pending);
    };
    self.registration.getNotifications = async () => [];
    self.registration.showNotification = async (title, options) => {
      notification = { ...options, title };
      const { body, tag, data, image, actions } = options;
      for (const client of await self.clients.matchAll({ type: 'window' })) {
        client.postMessage({ title, body, tag, url: data.url, image: Boolean(image), actions: (actions || []).map(item => item.action) });
      }
    };
  });

  async function push(id) {
    await page.evaluate(() => {
      window.shown = null;
      navigator.serviceWorker.onmessage = event => {
        if (event.source === navigator.serviceWorker.controller) window.shown = event.data;
      };
    });
    const data = JSON.stringify({ notification_id: id, access_token: 'fixture', preferred_locale: 'ja', title: 'Fallback', body: 'Open notifications' });
    await session.send('ServiceWorker.deliverPushMessage', { origin, registrationId, data });
    await page.waitForFunction(tag => window.shown?.tag === tag, id, { timeout: 10000 });
    return page.evaluate(() => window.shown);
  }

  async function click(action) {
    assert(await page.evaluate(value => window.shown.actions.includes(value), action));
    await page.evaluate(() => {
      window.shown = null;
    });
    await workers[0].evaluate(value => self.clickAction(value), action);
    await page.waitForFunction(() => window.shown !== null, undefined, { timeout: 10000 });
    return page.evaluate(() => window.shown);
  }

  const mention = {
    tag: '51', title: 'Aliceさんがあなたに返信しました', body: 'hello & hi', url: '/web/statuses/900',
    image: false, actions: ['reblog', 'favourite'],
  };
  assert.deepEqual(await push('51'), mention);
  assert.deepEqual(await push('52'), { ...mention, tag: '52', body: 'Content warning', actions: ['expand'] });
  const expanded = { ...mention, tag: '52', image: true };
  assert.deepEqual(await click('expand'), expanded);
  assert.deepEqual(await click('favourite'), { ...expanded, actions: ['reblog'] });
  assert.deepEqual(await click('reblog'), { ...expanded, actions: [] });
  assert.deepEqual(await push('53'), {
    tag: '53', title: 'Fallback', body: 'Open notifications', url: '/web/notifications', image: false, actions: [],
  });
  assert.deepEqual(apiResponses, [
    ['/api/v1/notifications/51', 200],
    ['/api/v1/notifications/52', 200],
    ['/api/v1/statuses/900/favourite', 200],
    ['/api/v1/statuses/900/reblog', 200],
    ['/api/v1/notifications/53', 503],
  ]);
  for (const [path] of apiResponses) {
    assert.equal(await page.evaluate(async url => Boolean(await caches.match(url)), path), false);
  }
  process.stdout.write('Verified synthetic Push expansion, favourite and reblog actions on loopback\n');
}

async function offlineTab(context, origin, release, cold) {
  const page = await context.newPage();
  const failed = [];
  page.on('requestfailed', request => failed.push(new URL(request.url()).pathname));
  const response = await page.goto(origin + '/web/home');
  assert.equal(response.status(), 200);
  assert(response.fromServiceWorker());
  assert.equal(await response.text(), release.html);
  assert.deepEqual(failed, []);
  assert(await page.evaluate(() => window.loadFeature()));
  if (cold) process.stdout.write('Verified offline startup without the HTTP cache\n');
  return page;
}

async function checkAssetPolicy(page, { corrupt, privateAsset, entry }) {
  const result = await page.evaluate(async ({ bad, restricted, script }) => {
    navigator.serviceWorker.controller.postMessage({
      type: 'fedibird:vite-assets', urls: [location.origin + '/unlisted-12345678.js'],
    });
    const rejected = await import(bad).then(() => false, () => true);
    await import(restricted);
    const query = await fetch(script + '?query');
    const authorized = await fetch(script, { headers: { Authorization: 'Bearer fixture' }, cache: 'no-store' });
    const cache = await caches.open('fedibird-vite-v1');
    const urls = (await cache.keys()).map(request => new URL(request.url));
    return [rejected, Boolean(window.corrupt), await query.text(), await authorized.text(),
      urls.some(url => [bad, restricted].includes(url.pathname) || url.search.includes('query'))];
  }, { bad: corrupt, restricted: privateAsset, script: entry });
  assert.deepEqual(result, [true, false, 'bypass', 'bypass', false]);
}

export async function checkInterruptedInstall(browser, origin, release) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(origin + '/setup');
    // Unregistering an old worker can leave a previous session on disk.
    await page.evaluate(async () => {
      const web = await caches.open('mastodon-web');
      await web.put('/', new Response('stale'));
    });

    // Only interrupt the worker's copy. The original window must still work.
    const root = origin + '/';
    await context.route(root, route => route.request().serviceWorker() ? route.abort('internetdisconnected') : route.continue());
    await Promise.all([
      context.waitForEvent('requestfailed', request => request.url() === root && request.serviceWorker()),
      page.goto(root),
    ]);
    await page.waitForFunction(() => window.localeLoaded && navigator.serviceWorker.controller);
    assert(await page.evaluate(async () => !await caches.match('/', { cacheName: 'mastodon-web' })));
    await context.unroute(root);

    const retry = await page.goto(origin + '/web/home');
    assert(retry.fromServiceWorker());
    await waitForWorkerCondition(page, async () => Boolean(await caches.match('/', { cacheName: 'mastodon-web' })));
    assert.equal(await page.evaluate(async () => (await caches.match('/', { cacheName: 'mastodon-web' })).text()), release.html);
    process.stdout.write('Verified first root download failure, stale home removal and online retry\n');
  } finally {
    await context.close();
  }
}

export async function checkWorker(browser, origin, release, disconnect) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(origin + '/setup');
    await page.evaluate(async () => {
      for (const name of ['fedibird-vite-v1', 'unrelated']) {
        const cache = await caches.open(name);
        await cache.put('/stale', new Response('previous release'));
      }
    });
    // A second tab loads its own stylesheet before the first tab's worker
    // claims it, but calls install() only after it has a controller.
    const second = await context.newPage();
    await second.goto(origin + '/setup');
    assert(await second.evaluate(() => navigator.serviceWorker.controller === null));
    await second.addStyleTag({ url: origin + release.contrast });

    await page.goto(origin);
    await page.waitForFunction(() => window.loadFeature && navigator.serviceWorker.controller);
    await second.waitForFunction(() => navigator.serviceWorker.controller);
    await second.evaluate(install);
    assert(await page.evaluate(() => window.loadFeature()));
    await waitForWorkerCondition(page, async paths => {
      if (!await caches.match('/', { cacheName: 'mastodon-web' })) return false;
      const cache = await caches.open('fedibird-vite-v1');
      const cached = (await cache.keys()).map(request => new URL(request.url).pathname);
      return !cached.includes('/stale') && paths.every(path => cached.includes(path));
    }, [release.entry, release.lazy, release.theme, release.contrast]);
    assert(await page.evaluate(async () => Boolean(await caches.match('/stale', { cacheName: 'unrelated' }))));
    const session = await context.newCDPSession(page);
    await checkPush(page, session, origin);
    await checkAssetPolicy(page, release);

    // Block both page and worker network access. Use a different document so
    // the original tab's JS module map cannot satisfy the dynamic import.
    disconnect(true);
    await context.setOffline(true);
    await offlineTab(context, origin, release, false);
    await session.send('Network.clearBrowserCache');
    const fresh = await offlineTab(context, origin, release, true);
    await fresh.addStyleTag({ url: origin + release.contrast });
    process.stdout.write('Verified offline theme from a tab claimed before registration\n');

    await context.setOffline(false);
    disconnect(false);
    const signedOut = await page.evaluate(async () => {
      const cache = await caches.open('mastodon-web');
      const before = Boolean(await cache.match('/'));
      const response = await fetch('/auth/sign_out', { method: 'POST' });
      return [before, response.status, Boolean(await cache.match('/'))];
    });
    assert.deepEqual(signedOut, [true, 204, false]);
    process.stdout.write('Verified offline navigation with warm HTTP cache, sign-out cleanup and three synthetic Push events\n');
  } finally {
    disconnect(false);
    await context.close();
  }
}
