// Only launched by the Rails test runner with disposable accounts on stdin.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { chromium } from 'playwright-core';

import { waitForWorkerCondition } from './fixtures/vite_release/worker_checks.mjs';

assert.equal(process.env.RAILS_ENV, 'test');
const port = Number(process.argv[2]);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = 'http://127.0.0.1:' + port;
const viewers = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(viewers.length, 2);
assert.notEqual(viewers[0].id, viewers[1].id);

async function checkViewer(page, viewer, other) {
  const form = page.locator('form[action="/auth/sign_in"]');
  await form.waitFor();
  assert((await page.context().cookies(origin)).some(cookie => cookie.name === '_mastodon_session'), 'Missing Rails session cookie');
  assert(await form.locator('input[name="authenticity_token"]').evaluate(input => Boolean(input.value)), 'Missing form token');
  await form.locator('input[name="user[email]"]').fill(viewer.email);
  await form.locator('input[name="user[password]"]').evaluate((field, password) => {
    field.value = password;
  }, viewer.password);
  const [login] = await Promise.all([
    page.waitForResponse(response => response.url() === origin + '/auth/sign_in' && response.request().method() === 'POST'),
    form.locator('[type="submit"]').click(),
  ]);
  assert([302, 303].includes(login.status()), 'Expected successful Rails sign-in redirect');
  await page.locator('#mastodon textarea').first().waitFor();
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  await page.goto(origin + '/web/timelines/home');
  await page.locator('#mastodon .column-header').filter({ hasText: 'ホーム' }).first().waitFor();

  const token = await page.evaluate(async ({ id, username, previous }) => {
    const state = JSON.parse(document.getElementById('initial-state').textContent);
    const app = document.getElementById('mastodon');
    if (state.meta.me !== id || state.accounts[id]?.username !== username || state.accounts[previous]) return null;
    if (!app.innerText.includes('@' + username) || !document.querySelector('script[type="module"][src^="/vite/assets/application-"]')) return null;
    const response = await fetch('/api/v1/accounts/verify_credentials', {
      headers: { Authorization: 'Bearer ' + state.meta.access_token },
    });
    if (!response.ok || (await response.json()).id !== id) return null;
    return state.meta.access_token;
  }, { id: viewer.id, username: viewer.username, previous: other.id });
  assert(token, 'Expected the current Rails viewer in the Vite UI, initial state and API');

  await waitForWorkerCondition(page, async id => {
    const root = await (await caches.open('mastodon-web')).match('/');
    if (!root) return false;
    const html = new DOMParser().parseFromString(await root.text(), 'text/html');
    const state = html.getElementById('initial-state');
    return state && JSON.parse(state.textContent).meta.me === id;
  }, viewer.id);

  await page.locator('#mastodon a[href="/auth/sign_out"]').first().press('Enter');
  await page.locator('.confirmation-modal__action-bar button').last().press('Enter');
  await page.waitForURL(origin + '/auth/sign_in');
  await form.waitFor();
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
    await checkViewer(page, viewer, viewers[1 - index]);
    process.stdout.write(`Verified WebUI viewer ${index + 1}, cached identity, logout and token revocation\n`);
  }
} finally {
  await browser.close();
}
