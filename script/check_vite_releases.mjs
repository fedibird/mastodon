// Run against the production Webpacker worker in a fresh browser profile.
// The two tiny Vite builds let us switch the HTML independently of its chunks.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium } from 'playwright-core';
// Vite 8 provides only package exports, which the legacy ESLint resolver cannot read.
// eslint-disable-next-line import/no-unresolved
import { build } from 'vite';
import integrity from 'vite-plugin-manifest-sri';

import { aliases } from '../config/vite/legacy.mjs';
import { install } from '../config/vite/offline_runtime.mjs';
import { buildViteWorker, buildWebpackerRollbackWorker } from './build_vite_worker.mjs';
import { checkFirstHome, checkHomeRaces, checkWebpackerRollback } from './fixtures/vite_release/home_checks.mjs';
import { checkRestart } from './fixtures/vite_release/restart_checks.mjs';
import { checkWebUi, webUiApi, webUiRelease } from './fixtures/vite_release/webui.mjs';
import { checkInterruptedInstall, checkWorker, notificationApi, waitForWorkerCondition } from './fixtures/vite_release/worker_checks.mjs';
import { stageViteAssets } from './stage_vite_assets.mjs';

async function release(version, root) {
  const outDir = join(root, version);
  await build({
    configFile: false,
    envDir: false,
    publicDir: false,
    base: './',
    logLevel: 'warn',
    resolve: { alias: aliases },
    plugins: [integrity({ algorithms: ['sha256'], manifestPaths: ['.vite/manifest.json'] })],
    define: { 'import.meta.env.VITE_TEST_RELEASE': JSON.stringify(version) },
    build: {
      outDir,
      emptyOutDir: false,
      manifest: true,
      rolldownOptions: { input: 'script/fixtures/vite_release/entry.js' },
    },
  });

  const path = stageViteAssets(outDir, join(root, 'store'));
  const chunks = Object.values(JSON.parse(readFileSync(path)));
  const entry = chunks.find(chunk => chunk.isEntry);
  const lazy = chunks.find(chunk => chunk.isDynamicEntry);
  return {
    version,
    entry: '/vite/' + entry.file,
    html: `<!doctype html><link rel="icon" href="data:,"><script type="module" integrity="${entry.integrity}" src="/vite/${entry.file}"></script>`,
    lazy: '/vite/' + lazy.file,
  };
}

// Confirm the real application build includes the root worker registration.
// The fixture below exercises the same alias without requiring Rails or login.
const output = 'tmp/vite-build';
const manifest = JSON.parse(readFileSync(output + '/.vite/manifest.json', 'utf8'));
const application = readFileSync(output + '/' + manifest['app/javascript/packs/application.js'].file, 'utf8');
assert(application.includes('/sw.js'), 'Missing worker registration in the Vite application');
assert(!application.includes('offline-plugin: runtime was installed without OfflinePlugin'));

// Run a real locale, theme, and lazy feature without mounting a signed-in UI.
function offlineRelease() {
  const entry = manifest['tmp/vite-packs/locale_ja.js'];
  const theme = manifest['app/javascript/styles/application.scss'];
  const lazy = manifest['app/javascript/mastodon/features/keyboard_shortcuts/index.js'];
  return {
    entry: '/vite/' + entry.file,
    lazy: '/vite/' + lazy.file,
    theme: '/vite/' + theme.file,
    contrast: '/vite/' + manifest['app/javascript/styles/contrast.scss'].file,
    corrupt: '/vite/' + manifest['tmp/vite-packs/locale_fr.js'].file,
    privateAsset: '/vite/' + manifest['tmp/vite-packs/locale_de.js'].file,
    html: `<!doctype html><html lang="ja"><link rel="icon" href="data:,">
      <script id="initial-state" type="application/json">{"meta":{"locale":"ja","me":"1","access_token":"fixture"}}</script>
      <link id="theme" rel="stylesheet" integrity="${theme.integrity}" href="/vite/${theme.file}">
      <script type="module" integrity="${entry.integrity}" src="/vite/${entry.file}" onload="window.localeLoaded = true"></script>
      <script type="module">
        (${install})();
        window.loadFeature = async () => Boolean(window.localeLoaded && document.getElementById('theme').sheet &&
          (await import('/vite/${lazy.file}')).default);
      </script></html>`,
  };
}

let worker = readFileSync('public/sw.js', 'utf8');
const files = new Map();
const requests = new Set();
let current;
let updating = false;
let disconnected = false;
let immutable = false;

// Serve the generated packs, worker externals and WebUI notification sounds.
for (const file of readdirSync('public/packs', { recursive: true, withFileTypes: true })) {
  if (!file.isFile()) continue;
  const path = `${file.parentPath}/${file.name}`;
  if (/\.(?:map|gz|html)$/.test(path)) continue;
  files.set(path.slice('public'.length), readFileSync(path));
}
for (const path of ['/emoji/1f602.svg', '/emoji/sheet_15.png', '/sounds/boop.ogg', '/sounds/boop.mp3']) {
  files.set(path, readFileSync('public' + path));
}

const root = mkdtempSync(join(tmpdir(), 'vite-releases-'));
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (disconnected) return req.socket.destroy();
  requests.add(path);
  if (current.webui && path.startsWith('/api/')) return webUiApi(req, res, path);
  if (path.startsWith('/api/v1/notifications/') || path.startsWith('/api/v1/statuses/')) return notificationApi(req, res, path);
  if (path === '/auth/sign_out' && req.method === 'POST') return res.writeHead(204).end();
  // Force network reads during rollback checks. The offline phase switches
  // successful Vite responses to the Nginx cache policy.
  res.setHeader('Cache-Control', path.startsWith('/packs/') ? 'public, max-age=3600' : 'no-store');
  if (path === '/setup') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html>');
  if (path === '/' || (current.webui && path.startsWith('/web/'))) {
    res.setHeader('Content-Type', 'text/html');
    return res.end(current.html);
  }
  if (path.endsWith('.js')) res.setHeader('Content-Type', 'text/javascript');
  // A byte-only update exercises the waiting lifecycle without changing worker logic.
  if (path === '/sw.js') return res.end(updating ? worker + '\n// update\n' : worker);
  if (path.endsWith('.css')) res.setHeader('Content-Type', 'text/css');
  if (/^\/vite\/assets\/[\w.-]+\.[a-z0-9]+$/i.test(path)) {
    try {
      if (req.url.endsWith('?query') || req.headers.authorization === 'Bearer fixture') return res.end('bypass');
      const bytes = readFileSync(join(root, 'store/public', path));
      if (immutable) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      if (path === current.corrupt) return res.end('window.corrupt = true;');
      if (path === current.privateAsset) res.setHeader('Cache-Control', 'private, no-store');
      return res.end(bytes);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (files.has(path)) return res.end(files.get(path));
  if (path !== '/favicon.ico') console.warn('Missing test asset:', path);
  return res.writeHead(404).end();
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

  const first = await release('A', root);
  current = first;
  const oldTab = await openTab();
  const second = await release('B', root);
  assert.notEqual(first.lazy, second.lazy);
  current = second;
  const newTab = await openTab();
  await load(oldTab, first);
  current = first;
  await load(newTab, second);
  const restored = await openTab();
  assert.equal(await restored.evaluate(() => window.loadFeature()), first.version);

  updating = true;
  await restored.evaluate(async () => (await navigator.serviceWorker.ready).update());
  await waitForWorkerCondition(restored, async () => {
    const registration = await navigator.serviceWorker.ready;
    return registration.waiting?.state === 'installed' && registration.active === navigator.serviceWorker.controller;
  });
  await Promise.all(context.pages().map(page => page.close()));
  const afterUpdate = await openTab();
  await waitForWorkerCondition(afterUpdate, async () => {
    const registrations = await navigator.serviceWorker.getRegistrations();
    const [registration] = registrations;
    return registrations.length === 1 && !registration.installing && !registration.waiting &&
      registration.active?.state === 'activated' && registration.active === navigator.serviceWorker.controller;
  });
  assert.deepEqual(errors, []);
  await context.close();

  // Start over with the optional Vite worker and the staged Nginx cache policy.
  updating = false;
  immutable = true;
  current = offlineRelease();
  const staged = stageViteAssets(output, join(root, 'store'));
  const source = buildViteWorker('', staged);
  await checkHomeRaces(source);
  await checkWebpackerRollback(buildWebpackerRollbackWorker(''));
  await checkFirstHome(source, current, manifest);
  worker = buildViteWorker(worker, staged);
  await checkInterruptedInstall(browser, origin, current);
  await checkRestart(browser, origin, value => {
    disconnected = value;
  });
  await checkWorker(browser, origin, current, value => {
    disconnected = value;
  });
  assert(!requests.has('/unlisted-12345678.js'), 'Worker fetched an unlisted URL');

  current = webUiRelease(manifest, origin);
  await checkWebUi(browser, origin, value => {
    disconnected = value;
  });
}

let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await check(browser, `http://127.0.0.1:${server.address().port}`);
  process.stdout.write('Verified Vite lazy imports across upgrade and rollback, root worker installation and update\n');
} finally {
  server.close();
  rmSync(root, { recursive: true, force: true });
  await browser?.close();
}
