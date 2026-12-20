// Only launched by the Rails test runner with disposable accounts on stdin.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { chromium } from 'playwright-core';

import { checkAdminPages } from './fixtures/vite_release/admin_checks.mjs';
import { checkOcr } from './fixtures/vite_release/ocr_checks.mjs';
import { checkPublicPages } from './fixtures/vite_release/public_checks.mjs';
import { checkLocaleSwitch } from './fixtures/vite_release/translation_checks.mjs';
import { waitForWorkerCondition } from './fixtures/vite_release/worker_checks.mjs';

assert.equal(process.env.RAILS_ENV, 'test');
const port = Number(process.argv[2]);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = 'http://127.0.0.1:' + port;
const cdnPort = Number(process.argv[3]);
assert(Number.isInteger(cdnPort) && cdnPort > 0 && cdnPort < 65536 && cdnPort !== port);
const cdn = 'http://localhost:' + cdnPort + '/prefix';
const viewers = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(viewers.length, 2);
assert.notEqual(viewers[0].id, viewers[1].id);

const selector = join(dirname(process.env.FEDIBIRD_VITE_MANIFEST), '..', 'use-next');
const manifest = JSON.parse(readFileSync(process.env.FEDIBIRD_VITE_MANIFEST, 'utf8'));
const [first, second] = [manifest, JSON.parse(readFileSync(process.env.FEDIBIRD_VITE_NEXT_MANIFEST, 'utf8'))].map(release => {
  const application = release['app/javascript/packs/application.js'];
  return {
    entry: '/vite/' + application.file,
    integrity: application.integrity,
    theme: '/vite/' + release['app/javascript/styles/application.scss'].file,
    light: '/vite/' + release['app/javascript/styles/mastodon-light.scss'].file,
    lightIntegrity: release['app/javascript/styles/mastodon-light.scss'].integrity,
    lazy: '/vite/' + release['app/javascript/mastodon/features/keyboard_shortcuts/index.js'].file,
  };
});
assert.notEqual(first.entry, second.entry);
assert.notEqual(first.theme, second.theme);
assert.notEqual(first.lazy, second.lazy);

async function openHome(page, viewer, other, release) {
  const response = await page.goto(origin + '/web/timelines/home');
  assert.equal(response.status(), 200);
  await page.locator('#mastodon .column-header').filter({ hasText: 'ホーム' }).first().waitFor();

  assert.equal(await page.locator('script[type="module"][src*="/vite/assets/application-"]').getAttribute('src'), release.entry);
  const token = await page.evaluate(({ id, username, previous }) => {
    const state = JSON.parse(document.getElementById('initial-state').textContent);
    const app = document.getElementById('mastodon');
    if (state.meta.me !== id || state.accounts[id]?.username !== username || state.accounts[previous]) return null;
    if (!app.innerText.includes('@' + username)) return null;
    return state.meta.access_token;
  }, { id: viewer.id, username: viewer.username, previous: other.id });
  assert(token, 'Expected the current Rails viewer in the Vite UI and initial state');
  return { response, token };
}

async function checkHome(page, viewer, other, release) {
  const { token } = await openHome(page, viewer, other, release);
  assert(await page.evaluate(async ({ id, value }) => {
    const response = await fetch('/api/v1/accounts/verify_credentials', {
      headers: { Authorization: 'Bearer ' + value },
    });
    return response.ok && (await response.json()).id === id;
  }, { id: viewer.id, value: token }), 'Unexpected Rails viewer in the API');

  await waitForWorkerCondition(page, async ({ id, entry }) => {
    const root = await (await caches.open('mastodon-web')).match('/');
    if (!root) return false;
    const html = new DOMParser().parseFromString(await root.text(), 'text/html');
    const state = html.getElementById('initial-state');
    return state && JSON.parse(state.textContent).meta.me === id &&
      Boolean(html.querySelector(`script[src="${entry}"]`));
  }, { id: viewer.id, entry: release.entry });

  return token;
}

async function withOfflinePage(page, check) {
  const context = page.context();
  const session = await context.newCDPSession(page);
  // Keep the server unavailable to browser-initiated worker updates too.
  const offlineFlag = join(dirname(selector), 'offline');
  writeFileSync(offlineFlag, '', { flag: 'wx' });
  try {
    await context.setOffline(true);
    await session.send('Network.clearBrowserCache');
    const offline = await context.newPage();
    try {
      await check(offline);
      await offline.locator('#mastodon textarea').first().waitFor();
      assert(await offline.evaluate(async () => {
        if (navigator.onLine) return false;
        for (const name of await caches.keys()) {
          const requests = await (await caches.open(name)).keys();
          if (requests.some(request => new URL(request.url).pathname.startsWith('/api/'))) return false;
        }
        return true;
      }), 'Expected an offline browser without cached API responses');
    } finally {
      await offline.close();
    }
  } finally {
    unlinkSync(offlineFlag);
    await context.setOffline(false);
    await session.detach();
  }
}

async function checkOfflineHome(page, viewer, other, token, release) {
  await withOfflinePage(page, async offline => {
    const [{ response, token: cachedToken }, entry] = await Promise.all([
      openHome(offline, viewer, other, release),
      offline.waitForResponse(origin + release.entry),
    ]);
    assert.equal(entry.status(), 200);
    assert(response.fromServiceWorker() && entry.fromServiceWorker(), 'Expected cached HTML and application module');
    assert(cachedToken === token, 'Offline startup changed the session');
  });
  process.stdout.write(`Verified offline signed-in home for release ${release === second ? 'B' : 'A'} without HTTP cache\n`);
}

async function interruptUpgrade(oldTab, path, stale = false) {
  const context = oldTab.context();
  const page = await context.newPage();
  const url = origin + path;
  const abort = route => route.abort('internetdisconnected');
  await context.route(url, abort);
  try {
    // A failed entry can still leave B's stylesheet in Cache Storage.
    await oldTab.evaluate(async asset => {
      const cache = await caches.open('fedibird-vite-v1');
      await cache.delete(asset, { ignoreSearch: true });
    }, path);
    const [response] = await Promise.all([
      page.goto(origin + '/web/timelines/home'),
      page.waitForEvent('requestfailed', request => request.url() === url),
    ]);
    assert.equal(response.status(), 200);
    assert(response.fromServiceWorker());
    assert.equal(await page.locator(`script[src="${second.entry}"]`).count(), 1);
    if (stale) {
      await waitForWorkerCondition(oldTab, async () => !await (await caches.open('mastodon-web')).match('/'));
      return;
    }
    if (path === second.theme) await page.locator('#mastodon textarea').first().waitFor();
    assert(await page.evaluate(async entry => {
      const root = await (await caches.open('mastodon-web')).match('/');
      return root && (await root.text()).includes(entry);
    }, first.entry), 'Interrupted upgrade replaced the last usable home');
  } finally {
    await context.unroute(url, abort);
    await page.close();
  }
}

async function checkTransition(oldTab, viewer, other, token, from, to) {
  const context = oldTab.context();
  async function updateWorker(release) {
    if (release === second) writeFileSync(selector, '', { flag: 'wx' });
    else unlinkSync(selector);

    await oldTab.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      window.previousWaiting = registration.waiting;
      await registration.update();
    });
    await waitForWorkerCondition(oldTab, async () => {
      const registration = await navigator.serviceWorker.ready;
      return registration.waiting !== window.previousWaiting && registration.waiting?.state === 'installed' &&
        registration.active === navigator.serviceWorker.controller;
    });
  }

  await updateWorker(to);

  // Installation alone must not strand the cached home on an unseen release.
  await checkOfflineHome(oldTab, viewer, other, token, from);

  if (to === second) {
    for (const path of [second.entry, second.theme]) {
      await interruptUpgrade(oldTab, path);
      await checkOfflineHome(oldTab, viewer, other, token, first);
      process.stdout.write(`Verified offline A after interrupted B ${path === second.entry ? 'JS' : 'CSS'}\n`);
    }

    // A failed load must not preserve a previous session, even for the same account.
    await oldTab.evaluate(async () => {
      const cache = await caches.open('mastodon-web');
      const root = await cache.match('/');
      const html = await root.text();
      const stale = html.replace(/"access_token"\s*:\s*"[^"]+"/, '"access_token":"expired"');
      if (html === stale) throw new Error('Missing token in saved home');
      await cache.put('/', new Response(stale, { headers: { 'Content-Type': 'text/html' } }));
    });
    await interruptUpgrade(oldTab, second.entry, true);
    process.stdout.write('Verified removal of stale session after interrupted B upgrade\n');
  }

  // A new tab already gets the new HTML while the old worker still controls both.
  const newTab = await context.newPage();
  assert(await checkHome(newTab, viewer, other, to) === token, 'New tab lost the signed-in session');
  const [chunk] = await Promise.all([
    oldTab.waitForResponse(origin + from.lazy),
    oldTab.locator('a[href="/web/keyboard-shortcuts"]').first().press('Enter'),
  ]);
  assert.equal(chunk.status(), 200);
  assert(chunk.fromServiceWorker(), 'Expected the old worker to handle its lazy chunk');
  await oldTab.locator('#mastodon .keyboard-shortcuts').waitFor();
  assert.equal(await oldTab.locator('html').getAttribute('data-vite-release'), from === second ? 'B' : null);
  await waitForWorkerCondition(oldTab, async lazy => {
    const registration = await navigator.serviceWorker.ready;
    const cache = await caches.open('fedibird-vite-v1');
    return registration.waiting?.state === 'installed' && Boolean(await cache.match(lazy, { ignoreSearch: true }));
  }, from.lazy);

  // The target was unknown to the active worker. Check its exact digest key,
  // then require a fresh offline tab to use it before the update activates.
  assert(await newTab.evaluate(async ({ entry, integrity }) => {
    const cache = await caches.open('fedibird-vite-v1');
    return Boolean(await cache.match(entry + '?integrity=' + integrity));
  }, to), 'Missing application module under the waiting manifest digest');
  await checkOfflineHome(newTab, viewer, other, token, to);
  assert(await oldTab.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    return registration.waiting?.state === 'installed' && registration.active === navigator.serviceWorker.controller;
  }), 'Expected the update to remain waiting throughout offline startup');
  process.stdout.write(`Verified offline homes before and after visiting ${to === second ? 'B' : 'A'} while the update waits\n`);

  if (to === second) {
    // Restore A before B activates. No new online navigation has replaced B's home.
    await updateWorker(first);
    await checkOfflineHome(newTab, viewer, other, token, second);
    process.stdout.write('Verified offline B after replacing its waiting worker with A\n');
    await updateWorker(second);
  }

  await Promise.all([oldTab.close(), newTab.close()]);
  const activated = await context.newPage();
  assert(await checkHome(activated, viewer, other, to) === token, 'Worker activation lost the signed-in session');
  await waitForWorkerCondition(activated, async ({ previous, current }) => {
    const registration = await navigator.serviceWorker.ready;
    const cache = await caches.open('fedibird-vite-v1');
    const paths = new Set((await cache.keys()).map(request => new URL(request.url).pathname));
    return !registration.installing && !registration.waiting && registration.active?.state === 'activated' &&
      registration.active === navigator.serviceWorker.controller && paths.has(current) && !paths.has(previous);
  }, { previous: from.lazy, current: to.entry });
  process.stdout.write(`Verified signed-in ${to === second ? 'upgrade' : 'rollback'}, old tab lazy load and worker activation\n`);
  await checkOfflineHome(activated, viewer, other, token, to);
  return activated;
}

async function checkActiveTheme(page, href) {
  const active = page.locator('link[data-active-theme]');
  assert.equal(await active.count(), 1);
  assert(await active.evaluate((link, expected) =>
    link.href === expected && link.rel === 'stylesheet' && link.sheet && !link.disabled &&
    link.crossOrigin === 'anonymous' && link.integrity.startsWith('sha256-'), href), 'Wrong active theme: ' + href);
}

async function checkSystemTheme(context, host) {
  const page = await context.newPage();
  try {
    await page.emulateMedia({ colorScheme: 'dark' });
    assert.equal((await page.goto(origin + '/settings/preferences/appearance')).status(), 200);
    await checkActiveTheme(page, host + first.theme);
    const select = page.locator('#user_setting_theme');
    const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const dark = await background();
    await select.selectOption('mastodon-light');
    await page.waitForFunction(color => getComputedStyle(document.body).backgroundColor !== color, dark);
    const light = await background();

    // Compare against the explicit themes in this browser, without saving
    // the form or reloading when the OS preference changes.
    await select.selectOption('system');
    const themes = [
      ['dark', host + first.theme, manifest['app/javascript/styles/application.scss'].integrity],
      ['light', host + first.light, first.lightIntegrity],
    ];
    for (const [scheme, color] of [['dark', dark], ['light', light], ['dark', dark]]) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForFunction(({ themes, scheme, color }) => {
        const styles = [...document.querySelectorAll('link[rel="stylesheet"]:not([data-active-theme])')]
          .filter(link => themes.some(([, href]) => link.href === href));
        if (!document.querySelector('link[data-active-theme]').disabled || styles.length !== 2) return false;
        if (getComputedStyle(document.body).backgroundColor !== color) return false;
        return themes.every(([mode, href, integrity]) => {
          const link = styles.find(style => style.href === href);
          return link?.sheet && !link.disabled && link.crossOrigin === 'anonymous' && link.integrity === integrity &&
            matchMedia(link.media).matches === (scheme === mode);
        });
      }, { themes, scheme, color });
    }
    assert.equal(await select.inputValue(), 'system');
    process.stdout.write('Verified dark/light/dark system theme preview with ' + (host === origin ? 'same-origin' : 'cross-origin') + ' assets\n');
  } finally {
    await page.close();
  }
}

async function changeCdnTheme(context) {
  const settings = await context.newPage();
  try {
    const url = origin + '/settings/preferences/appearance';
    assert.equal((await settings.goto(url)).status(), 200);
    await checkActiveTheme(settings, cdn + first.theme);
    const select = settings.locator('#user_setting_theme');
    const before = await settings.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await select.selectOption('mastodon-light');
    await settings.waitForFunction(({ href, integrity, before }) => {
      const preview = [...document.querySelectorAll('link[rel="stylesheet"]')].find(link => link.href === href);
      return preview?.sheet && !preview.disabled && preview.media === 'all' &&
        preview.crossOrigin === 'anonymous' && preview.integrity === integrity &&
        document.querySelector('link[data-active-theme]').disabled &&
        getComputedStyle(document.body).backgroundColor !== before;
    }, { href: cdn + first.light, integrity: first.lightIntegrity, before });

    const [save] = await Promise.all([
      settings.waitForResponse(response => response.url() === url && response.request().method() === 'POST'),
      settings.locator('#edit_user button[type="submit"]').click(),
    ]);
    assert([302, 303].includes(save.status()), 'Expected Rails to save the theme and redirect');
    // The preview clone is not the saved theme. Wait for the redirected
    // document to mark the new stylesheet as active.
    await settings.waitForFunction(href => document.querySelector('link[data-active-theme]')?.href === href, cdn + first.light);
    await settings.waitForLoadState('load');
    assert.equal(await select.inputValue(), 'mastodon-light');
    await checkActiveTheme(settings, cdn + first.light);
  } finally {
    await settings.close();
  }
}

async function checkOldTab(tab, host) {
  await checkActiveTheme(tab, host + first.theme);
  const [chunk] = await Promise.all([
    tab.waitForResponse(host + first.lazy),
    tab.locator('a[href="/web/keyboard-shortcuts"]').first().press('Enter'),
  ]);
  assert.equal(chunk.status(), 200);
  assert.equal(chunk.fromServiceWorker(), host === origin);
  await tab.locator('#mastodon .keyboard-shortcuts').waitFor();
}

// After rollback keep both tabs open through the change of asset host.
async function checkCdn(oldTab, viewer, other, token) {
  const context = oldTab.context();
  const flag = join(dirname(selector), 'use-cdn');
  const page = await context.newPage();
  const loaded = new Set();
  page.on('response', response => {
    if (response.status() === 200 && !response.fromServiceWorker()) loaded.add(response.url());
  });
  writeFileSync(flag, '', { flag: 'wx' });
  try {
    const home = await openHome(page, viewer, other, { entry: cdn + first.entry });
    assert(home.token === token, 'CDN navigation changed the signed-in session');
    assert(home.response.fromServiceWorker());
    await page.locator('#mastodon textarea').first().waitFor();
    assert(await page.evaluate(async () => (await document.fonts.load('16px FontAwesome')).length > 0));
    // Inspect Rails tags before any runtime-generated module preloads.
    assert(await page.evaluate(({ html, prefix }) => {
      const parsed = new DOMParser().parseFromString(html, 'text/html');
      const selectors = ['script[type="module"][src]', 'link[rel="modulepreload"]', 'link[rel="stylesheet"][href*="/vite/"]'];
      return selectors.every(selector => {
        const tags = parsed.querySelectorAll(selector);
        return tags.length && [...tags].every(tag => (tag.src || tag.href).startsWith(prefix + '/vite/assets/') &&
          tag.crossOrigin === 'anonymous' && tag.integrity.startsWith('sha256-'));
      });
    }, { html: await home.response.text(), prefix: cdn }), 'Expected anonymous, integrity-protected CDN tags');

    await changeCdnTheme(context);
    await checkOldTab(oldTab, origin);

    // Switch back before the CDN tab imports its first shortcuts chunk.
    unlinkSync(flag);
    const restored = await context.newPage();
    try {
      const current = await openHome(restored, viewer, other, first);
      assert(current.token === token, 'Returning to same-origin assets changed the session');
      await checkActiveTheme(restored, origin + first.light);
      await checkOldTab(page, cdn);
    } finally {
      await restored.close();
    }
    process.stdout.write('Verified CDN theme preview and save, restored local theme and old-tab imports in both directions\n');
    for (const path of [first.entry, first.theme, first.lazy]) assert(loaded.has(cdn + path), 'Missing CDN asset ' + path);
    assert([...loaded].some(url => url.startsWith(cdn + '/vite/assets/') && url.endsWith('.woff2')), 'Missing CDN font');
    assert(await page.evaluate(async ({ id, value }) => {
      if (navigator.serviceWorker.controller?.scriptURL !== location.origin + '/sw.js') return false;
      const response = await fetch('/api/v1/accounts/verify_credentials', { headers: { Authorization: 'Bearer ' + value } });
      if (!response.ok || (await response.json()).id !== id) return false;
      for (const name of await caches.keys()) {
        const requests = await (await caches.open(name)).keys();
        if (requests.some(req => new URL(req.url).origin !== location.origin || new URL(req.url).pathname.startsWith('/api/'))) return false;
      }
      return true;
    }, { id: viewer.id, value: token }), 'Unexpected API identity, worker origin or cached request');
    process.stdout.write('Verified signed-in Rails WebUI with cross-origin Vite assets, fonts, lazy imports and same-origin API and worker\n');
  } finally {
    rmSync(flag, { force: true });
    await page.close();
  }
}

async function checkViewer(page, viewer, other, rollout) {
  const form = page.locator('form[action="/auth/sign_in"]');
  await form.waitFor();
  assert((await page.context().cookies(origin)).some(cookie => cookie.name === '_mastodon_session'), 'Missing Rails session cookie');
  assert(await form.locator('input[name="authenticity_token"]').evaluate(input => Boolean(input.value)), 'Missing form token');
  await form.locator('input[name="user[email]"]').fill(viewer.email);
  await form.locator('input[name="user[password]"]').evaluate((field, password) => {
    field.value = password;
  }, viewer.password);
  // Let the uncontrolled page run normally but interrupt the worker's
  // attempt to cache the entry during its first installation.
  const context = page.context();
  const url = origin + first.entry;
  const interrupt = route => route.request().serviceWorker() ? route.abort('internetdisconnected') : route.continue();
  if (!rollout) await context.route(url, interrupt);
  const [login] = await Promise.all([
    page.waitForResponse(response => response.url() === origin + '/auth/sign_in' && response.request().method() === 'POST'),
    rollout || context.waitForEvent('requestfailed', request => request.url() === url && request.serviceWorker()),
    form.locator('[type="submit"]').click(),
  ]);
  assert([302, 303].includes(login.status()), 'Expected successful Rails sign-in redirect');
  await page.locator('#mastodon textarea').first().waitFor();
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  if (!rollout) {
    await waitForWorkerCondition(page, async theme => {
      const cache = await caches.open('fedibird-vite-v1');
      return Boolean(await cache.match(theme, { ignoreSearch: true }));
    }, first.theme);
    assert(await page.evaluate(async entry => {
      const assets = await caches.open('fedibird-vite-v1');
      const web = await caches.open('mastodon-web');
      return !await assets.match(entry, { ignoreSearch: true }) && !await web.match('/');
    }, first.entry), 'First install saved the home without the application module');
    await context.unroute(url, interrupt);
    process.stdout.write('Verified no saved home after interrupted first application download\n');
  }
  const token = await checkHome(page, viewer, other, first);
  await withAssetHosts(async host => {
    // Give each host a cold language cache, separate from the offline tests.
    if (viewer === viewers[0]) {
      const context = await newContext(page.context().browser());
      try {
        await context.addCookies(await page.context().cookies(origin));
        await checkSystemTheme(context, host);
        await checkOcr(await context.newPage(), origin, host, manifest);
      } finally {
        await context.close();
      }
    }
    const admin = await page.context().newPage();
    try {
      await checkAdminPages(admin, origin, host, manifest, viewer.id, viewer === viewers[0]);
    } finally {
      await admin.close();
    }
  });
  if (rollout) {
    page = await checkTransition(page, viewer, other, token, first, second);
    page = await checkTransition(page, viewer, other, token, second, first);
    await checkCdn(page, viewer, other, token);
  } else {
    await checkOfflineHome(page, viewer, other, token, first);
    await withAssetHosts(host => checkLocaleSwitch(page, origin, host, manifest, viewer.id, token, withOfflinePage));
  }

  await page.locator('#mastodon a[href="/auth/sign_out"]').first().press('Enter');
  await page.locator('.confirmation-modal__action-bar button').last().press('Enter');
  await page.waitForURL(origin + '/auth/sign_in');
  await page.locator('form[action="/auth/sign_in"]').waitFor();
  assert(await page.evaluate(async () => !await (await caches.open('mastodon-web')).match('/')), 'Sign-out retained the previous HTML');
  const status = await page.evaluate(async value => {
    const response = await fetch('/api/v1/accounts/verify_credentials', {
      headers: { Authorization: 'Bearer ' + value },
    });
    return response.status;
  }, token);
  assert.equal(status, 401, 'Expected the signed-out WebUI token to be revoked');
}

async function newContext(browser) {
  const context = await browser.newContext({ locale: 'ja-JP' });
  // Keep this job independent of external streaming, Push and third-party assets.
  await context.routeWebSocket('**/*', () => {});
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.route(cdn + '/vite/assets/*', route => route.continue());
  await context.route(cdn + '/ocr/lang-data/eng.traineddata.gz', route => route.continue());
  await context.addInitScript(() => {
    delete window.PushManager;
  });
  return context;
}

async function withAssetHosts(check) {
  await check(origin);
  const flag = join(dirname(selector), 'use-cdn');
  writeFileSync(flag, '', { flag: 'wx' });
  try {
    await check(cdn);
  } finally {
    unlinkSync(flag);
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  // Keep guest cookies and the stored return URL out of the login checks.
  await withAssetHosts(async host => {
    const guest = await newContext(browser);
    try {
      await checkPublicPages(await guest.newPage(), origin, host, manifest);
    } finally {
      await guest.close();
    }
  });
  const context = await newContext(browser);
  const page = await context.newPage();
  page.on('response', response => {
    if (response.request().resourceType() === 'document') {
      process.stdout.write(`Document ${response.status()} ${new URL(response.url()).pathname}\n`);
    }
  });
  await page.goto(origin + '/auth/sign_in');
  for (const [index, viewer] of viewers.entries()) {
    await checkViewer(page, viewer, viewers[1 - index], index === 1);
    process.stdout.write(`Verified WebUI viewer ${index + 1}, cached identity, logout and token revocation\n`);
  }
} finally {
  await browser.close();
}
