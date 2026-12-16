// Only launched by the Rails test runner with disposable accounts on stdin.
import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { chromium } from 'playwright-core';

import { waitForWorkerCondition } from './fixtures/vite_release/worker_checks.mjs';

assert.equal(process.env.RAILS_ENV, 'test');
const port = Number(process.argv[2]);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = 'http://127.0.0.1:' + port;
const viewers = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(viewers.length, 2);
assert.notEqual(viewers[0].id, viewers[1].id);

const selector = join(dirname(process.env.FEDIBIRD_VITE_MANIFEST), '..', 'use-next');
const [first, second] = [process.env.FEDIBIRD_VITE_MANIFEST, process.env.FEDIBIRD_VITE_NEXT_MANIFEST].map(path => {
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  const application = manifest['app/javascript/packs/application.js'];
  return {
    entry: '/vite/' + application.file,
    integrity: application.integrity,
    theme: '/vite/' + manifest['app/javascript/styles/application.scss'].file,
    lazy: '/vite/' + manifest['app/javascript/mastodon/features/keyboard_shortcuts/index.js'].file,
  };
});
assert.notEqual(first.entry, second.entry);
assert.notEqual(first.theme, second.theme);
assert.notEqual(first.lazy, second.lazy);

async function openHome(page, viewer, other, release) {
  const response = await page.goto(origin + '/web/timelines/home');
  assert.equal(response.status(), 200);
  await page.locator('#mastodon .column-header').filter({ hasText: 'ホーム' }).first().waitFor();

  assert.equal(await page.locator('script[type="module"][src^="/vite/assets/application-"]').getAttribute('src'), release.entry);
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

async function checkOfflineHome(page, viewer, other, token, release) {
  const context = page.context();
  const session = await context.newCDPSession(page);
  // Keep the server unavailable to browser-initiated worker updates too.
  const offlineFlag = join(dirname(selector), 'offline');
  writeFileSync(offlineFlag, '', { flag: 'wx' });
  try {
    await context.setOffline(true);
    await session.send('Network.clearBrowserCache');
    const offline = await context.newPage();
    const [{ response, token: cachedToken }, entry] = await Promise.all([
      openHome(offline, viewer, other, release),
      offline.waitForResponse(origin + release.entry),
    ]);
    assert.equal(entry.status(), 200);
    assert(response.fromServiceWorker() && entry.fromServiceWorker(), 'Expected cached HTML and application module');
    assert(cachedToken === token, 'Offline startup changed the session');
    await offline.locator('#mastodon textarea').first().waitFor();
    assert(await offline.evaluate(async () => {
      if (navigator.onLine) return false;
      for (const name of await caches.keys()) {
        const requests = await (await caches.open(name)).keys();
        if (requests.some(request => new URL(request.url).pathname.startsWith('/api/'))) return false;
      }
      return true;
    }), 'Expected an offline browser without cached API responses');
    await offline.close();
    process.stdout.write(`Verified offline signed-in home for release ${release === second ? 'B' : 'A'} without HTTP cache\n`);
  } finally {
    unlinkSync(offlineFlag);
    await context.setOffline(false);
    await session.detach();
  }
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
  if (rollout) {
    page = await checkTransition(page, viewer, other, token, first, second);
    page = await checkTransition(page, viewer, other, token, second, first);
  } else {
    await checkOfflineHome(page, viewer, other, token, first);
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

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  const context = await browser.newContext({ locale: 'ja-JP' });
  // Keep this job independent of external streaming, Push and third-party assets.
  await context.routeWebSocket('**/*', () => {});
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.addInitScript(() => {
    delete window.PushManager;
  });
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
