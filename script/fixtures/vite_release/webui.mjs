import assert from 'node:assert/strict';

import { waitForWorkerCondition } from './worker_checks.mjs';

// Use only a synthetic viewer. The root worker will store this document in
// mastodon-web until sign-out or destruction of the disposable context.
export function webUiRelease(manifest, origin) {
  const account = {
    id: '1', username: 'fixture', acct: 'fixture', display_name: 'Fixture User', note: '',
    url: origin + '/@fixture', avatar: '/emoji/1f602.svg', avatar_static: '/emoji/1f602.svg',
    fields: [], emojis: [], followers_count: 0, following_count: 0, statuses_count: 0,
  };
  const state = {
    meta: {
      me: account.id, access_token: 'fixture', locale: 'ja', domain: new URL(origin).host,
      streaming_api_base_url: origin.replace('http:', 'ws:'), title: 'Test', advanced_layout: false, boost_modal: true,
      default_column_width: '330px', reduce_motion: true,
      emoji_mute_enabled: false, emoji_mute_enabled_known: true,
    },
    accounts: { [account.id]: account }, lists: [], settings: { introductionVersion: 20181216044202 }, search: {},
    compose: { me: account.id, default_privacy: 'public', prohibited_visibilities: [], prohibited_words: [] },
    languages: [['ja', 'Japanese', '日本語']], max_toot_chars: 500,
    media_attachments: { max_attachments: 4, accept_content_types: ['image/png'] },
  };
  const application = manifest['app/javascript/packs/application.js'];
  const scripts = [manifest['tmp/vite-packs/locale_ja.js'], application];
  const styles = new Set();
  const visited = new Set();
  function visit(chunk) {
    if (visited.has(chunk)) return;
    visited.add(chunk);
    for (const key of chunk.imports || []) visit(manifest[key]);
    for (const file of chunk.css || []) styles.add(Object.values(manifest).find(asset => asset.file === file));
  }
  visit(application);
  styles.add(manifest['app/javascript/styles/application.scss']);

  return {
    webui: true,
    html: `<!doctype html><html lang="ja"><head><link rel="icon" href="data:,">
      ${[...styles].map(asset => `<link rel="stylesheet" integrity="${asset.integrity}" href="/vite/${asset.file}">`).join('')}
      <script id="initial-state" type="application/json">${JSON.stringify(state)}</script>
      ${scripts.map(asset => `<script type="module" integrity="${asset.integrity}" src="/vite/${asset.file}"></script>`).join('')}
      </head><body class="app-body"><div id="mastodon" class="notranslate app-holder" data-props='{"locale":"ja"}'></div></body></html>`,
  };
}

export function webUiApi(req, res, path) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'GET') return res.writeHead(405).end();
  if (req.headers.authorization !== 'Bearer fixture') return res.writeHead(401).end();

  if (path === '/api/v1/timelines/home') {
    const account = {
      id: '2', username: 'author', acct: 'author', display_name: 'Fixture Author', note: '',
      url: '/@author', avatar: '/emoji/1f602.svg', avatar_static: '/emoji/1f602.svg',
      fields: [], emojis: [], followers_count: 0, following_count: 0, statuses_count: 1,
    };
    const status = {
      id: '123456789', account, visibility: 'public', content: '<p>Boost fixture</p>',
      uri: '/users/author/statuses/123456789', url: '/@author/123456789', created_at: new Date().toISOString(),
      emojis: [], media_attachments: [], mentions: [], tags: [], spoiler_text: '',
      favourites_count: 0, reblogs_count: 0, replies_count: 0, reblogged: false,
    };
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([status]));
  }

  const object = ['/api/v1/markers', '/api/v1/fedibird/preferences', '/api/v1/timelines/external_feed_capability'].includes(path);
  return res.writeHead(200, { 'Content-Type': 'application/json' }).end(object ? '{}' : '[]');
}

export async function checkWebUi(browser, origin, disconnect) {
  const context = await browser.newContext();
  const assets = new Set();
  const errors = [];
  try {
    // No live streaming connection or Push subscription is needed here.
    await context.routeWebSocket('**/*', () => {});
    await context.addInitScript(() => {
      delete window.PushManager;
    });
    context.on('weberror', event => errors.push(event.error().message));
    context.on('requestfailed', req => {
      const path = new URL(req.url()).pathname;
      if (path.startsWith('/vite/')) errors.push(path);
    });
    context.on('request', req => {
      const path = new URL(req.url()).pathname;
      if (req.method() === 'POST' && path.endsWith('/reblog')) errors.push(path);
      if (path.startsWith('/vite/') && ['script', 'stylesheet', 'font'].includes(req.resourceType())) assets.add(path);
    });

    async function visit(offline) {
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const response = await page.goto(origin + '/web/timelines/home');
      assert.equal(response.status(), 200);
      assert.equal(response.fromServiceWorker(), offline);
      await page.waitForFunction(() => navigator.serviceWorker.controller);
      await page.locator('#mastodon .column-header').filter({ hasText: 'ホーム' }).first().waitFor();
      await page.locator('#mastodon textarea').first().waitFor();
      assert((await page.locator('#mastodon').innerText()).includes('@fixture'));
      assert(await page.evaluate(async () => (await document.fonts.load('16px FontAwesome')).length > 0));
      if (!offline) {
        const status = page.locator('.status').filter({ hasText: 'Boost fixture' }).first();
        await status.locator('.status__action-bar .fa-retweet').click();
        await page.locator('.boost-modal__action-bar .privacy-dropdown__value-icon').click();
        const options = page.locator('.privacy-dropdown__option');
        await options.first().waitFor();
        assert.deepEqual(await options.evaluateAll(nodes => nodes.map(node => node.dataset.index)), ['public', 'unlisted', 'private', 'mutual']);
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
        await page.locator('.boost-modal__action-bar').waitFor({ state: 'hidden' });
        process.stdout.write('Verified boost visibility options without submitting a boost\n');
      }
      const link = page.locator('a[href="/web/keyboard-shortcuts"]').first();
      // Offline API failure notifications can temporarily cover the footer.
      if (offline) await link.press('Enter');
      else await link.click();
      await page.locator('#mastodon .keyboard-shortcuts').waitFor();
      assert.equal(await page.locator('.error-boundary').count(), 0);
      return page;
    }

    const [home, page] = await Promise.all([
      context.waitForEvent('response', response => new URL(response.url()).pathname === '/api/v1/timelines/home'),
      visit(false),
    ]);
    assert.equal(home.status(), 200);
    assert(assets.size > 0);
    await waitForWorkerCondition(page, async paths => {
      if (!await caches.match('/', { cacheName: 'mastodon-web' })) return false;
      const cache = await caches.open('fedibird-vite-v1');
      const cached = new Set((await cache.keys()).map(req => new URL(req.url).pathname));
      return paths.every(path => cached.has(path));
    }, [...assets]);

    const session = await context.newCDPSession(page);
    disconnect(true);
    await context.setOffline(true);
    await session.send('Network.clearBrowserCache');
    await visit(true);
    assert.deepEqual(errors, []);
    disconnect(false);
    await context.setOffline(false);
    assert(await page.evaluate(async () => {
      const root = await caches.open('mastodon-web');
      if (!await root.match('/')) return false;
      for (const name of await caches.keys()) {
        const requests = await (await caches.open(name)).keys();
        if (requests.some(req => new URL(req.url).pathname.startsWith('/api/'))) return false;
      }
      const response = await fetch('/auth/sign_out', { method: 'POST' });
      return response.ok && !await root.match('/');
    }));
    process.stdout.write('Verified Vite WebUI startup, Japanese home, composer, shortcuts and offline restart with a synthetic viewer\n');
  } finally {
    disconnect(false);
    await context.close();
  }
}
