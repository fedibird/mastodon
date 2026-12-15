// Run against the production Webpacker worker in a fresh browser profile.
// The two tiny Vite builds let us switch the HTML independently of its chunks.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { chromium } from 'playwright-core';
import { build } from 'vite';

import { aliases } from '../config/vite/legacy.mjs';

async function release(version) {
  const bundle = await build({
    configFile: false,
    envDir: false,
    publicDir: false,
    base: './',
    logLevel: 'warn',
    resolve: { alias: aliases },
    define: { 'import.meta.env.VITE_TEST_RELEASE': JSON.stringify(version) },
    build: {
      write: false,
      rolldownOptions: { input: 'script/fixtures/vite_release/entry.js' },
    },
  });

  const entry = bundle.output.find(chunk => chunk.isEntry);
  const lazy = bundle.output.find(chunk => chunk.isDynamicEntry);
  const digest = createHash('sha256').update(entry.code).digest('base64');
  return {
    version,
    html: `<!doctype html><link rel="icon" href="data:,"><script type="module" integrity="sha256-${digest}" src="/vite/${entry.fileName}"></script>`,
    lazy: '/vite/' + lazy.fileName,
    files: bundle.output,
  };
}

// Confirm the real application build includes the root worker registration.
// The fixture below exercises the same alias without requiring Rails or login.
const output = 'tmp/vite-build';
const manifest = JSON.parse(readFileSync(output + '/.vite/manifest.json', 'utf8'));
const application = readFileSync(output + '/' + manifest['app/javascript/packs/application.js'].file, 'utf8');
assert(application.includes('/sw.js'), 'Missing worker registration in the Vite application');
assert(!application.includes('offline-plugin: runtime was installed without OfflinePlugin'));

const first = await release('A');
const second = await release('B');
assert.notEqual(first.lazy, second.lazy);

const worker = readFileSync('public/sw.js', 'utf8');
const files = new Map();
const requests = new Set();
let current;
let updating = false;

// Publish new chunks before the HTML. Retain both generations on rollback.
function publish(next) {
  for (const chunk of next.files) {
    const path = '/vite/' + chunk.fileName;
    if (files.has(path)) assert.equal(files.get(path), chunk.code, `Overwritten asset: ${path}`);
    files.set(path, chunk.code);
  }
  current = next;
}

// Serve just the generated packs and the two external worker assets.
for (const file of readdirSync('public/packs', { recursive: true, withFileTypes: true })) {
  if (!file.isFile()) continue;
  const path = `${file.parentPath}/${file.name}`;
  if (/\.(?:map|gz|html)$/.test(path)) continue;
  files.set(path.slice('public'.length), readFileSync(path));
}
for (const path of ['/emoji/1f602.svg', '/emoji/sheet_15.png']) {
  files.set(path, readFileSync('public' + path));
}

const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  requests.add(path);
  // Let Chrome cache the worker's Webpacker precache batch. Force network
  // reads for Vite chunks so a warm browser cannot hide missing files.
  res.setHeader('Cache-Control', path.startsWith('/packs/') ? 'public, max-age=3600' : 'no-store');
  if (path === '/') {
    res.setHeader('Content-Type', 'text/html');
    return res.end(current.html);
  }
  if (path.endsWith('.js')) res.setHeader('Content-Type', 'text/javascript');
  // A byte-only update exercises the waiting lifecycle without changing worker logic.
  if (path === '/sw.js') return res.end(updating ? worker + '\n// update\n' : worker);
  if (files.has(path)) return res.end(files.get(path));
  if (path !== '/favicon.ico') console.warn('Missing test asset:', path);
  res.writeHead(404).end();
});

async function check(browser, origin) {
  const context = await browser.newContext();
  const errors = [];
  context.on('weberror', event => errors.push(event.error().message));
  context.on('console', message => {
    if (message.type() === 'error') console.error(message.text());
  });

  async function openTab() {
    const page = await context.newPage();
    await page.goto(origin);
    await page.waitForFunction(() => window.loadFeature && navigator.serviceWorker.controller);
    const scope = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return [registration.scope, navigator.serviceWorker.controller.scriptURL];
    });
    assert.deepEqual(scope, [origin + '/', origin + '/sw.js']);
    return page;
  }

  async function load(page, expected) {
    assert(!requests.has(expected.lazy), 'Expected a previously unfetched feature');
    assert.equal(await page.evaluate(() => window.loadFeature()), expected.version);
    assert(requests.has(expected.lazy), 'Expected a network request for the feature');
  }

  publish(first);
  const oldTab = await openTab();
  publish(second);
  const newTab = await openTab();
  await load(oldTab, first);
  publish(first);
  await load(newTab, second);
  const restored = await openTab();
  assert.equal(await restored.evaluate(() => window.loadFeature()), first.version);

  updating = true;
  await restored.evaluate(async () => (await navigator.serviceWorker.ready).update());
  await restored.waitForFunction(async () => {
    const registration = await navigator.serviceWorker.ready;
    return registration.waiting?.state === 'installed' && registration.active === navigator.serviceWorker.controller;
  });
  await Promise.all(context.pages().map(page => page.close()));
  const afterUpdate = await openTab();
  await afterUpdate.waitForFunction(async () => {
    const registrations = await navigator.serviceWorker.getRegistrations();
    const [registration] = registrations;
    return registrations.length === 1 && !registration.installing && !registration.waiting &&
      registration.active?.state === 'activated' && registration.active === navigator.serviceWorker.controller;
  });
  assert.deepEqual(errors, []);
  await context.close();
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await check(browser, `http://127.0.0.1:${server.address().port}`);
  console.log('Verified Vite lazy imports across upgrade and rollback, root worker installation and update');
} finally {
  await browser.close();
  server.close();
}
