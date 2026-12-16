// Build an optional same-origin /sw.js alongside the Webpacker output.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateManifest } from './stage_vite_assets.mjs';

// Embedded verbatim in the classic worker. No imports or outer bindings.
function installViteAssets(entries) {
  // The Webpacker install handler reads this when the install event fires.
  self.fedibirdViteAssets = true;
  const assets = new Map(entries.map(([file, digest]) => [self.location.origin + '/vite/' + file, digest]));
  const open = () => caches.open('fedibird-vite-v1');
  const key = (url, digest) => url + '?integrity=' + digest;

  async function load(url, digest = assets.get(url)) {
    const cache = await open().catch(() => null);
    const hit = await cache?.match(key(url, digest)).catch(() => null);
    if (hit) return hit;

    const response = await fetch(url, { credentials: 'omit', redirect: 'error', integrity: digest });
    const policy = (response.headers.get('cache-control') || '').toLowerCase().split(',').map(value => value.split('=')[0].trim());
    if (cache && response.status === 200 && policy.includes('public') && policy.includes('immutable') &&
        !policy.some(value => ['private', 'no-store', 'no-cache'].includes(value))) {
      // Storage pressure must not break the online application.
      await cache.put(key(url, digest), response.clone()).catch(() => {});
    }
    return response;
  }

  // The active worker still controls tabs that loaded the next release.
  // Ask the installed worker directly. Never accept a digest from a page.
  function waitingDigest(waiting, url) {
    return new Promise(resolve => {
      const { port1, port2 } = new MessageChannel();
      const timeout = setTimeout(() => finish(), 1500);
      function finish(digest) {
        clearTimeout(timeout);
        port1.close();
        resolve(waiting === self.registration.waiting ? digest : undefined);
      }
      port1.onmessage = event => finish(event.data);
      port1.onmessageerror = () => finish();
      try {
        waiting.postMessage({ type: 'fedibird:vite-digest', url }, [port2]);
      } catch {
        finish();
      }
    });
  }

  async function loadWaiting(request, waiting) {
    const digest = await waitingDigest(waiting, request.url);
    // Older workers may not reply. Pass through without touching the cache.
    return digest ? load(request.url, digest) : fetch(request);
  }

  self.addEventListener('fetch', event => {
    const { request } = event;
    if (request.method !== 'GET' || request.headers.has('authorization') ||
        request.headers.has('range') || !['script', 'style', 'font', 'image', 'worker'].includes(request.destination)) return;

    if (assets.has(request.url)) {
      event.respondWith(load(request.url));
      return;
    }

    const { waiting } = self.registration;
    if (waiting && request.url.startsWith(self.location.origin + '/vite/assets/') && !/[?#]/.test(request.url)) {
      event.respondWith(loadWaiting(request, waiting));
    }
  });

  self.addEventListener('message', event => {
    if (event.data?.type === 'fedibird:vite-digest' && event.source && event.source === self.registration.active) {
      event.ports[0]?.postMessage(assets.get(event.data.url));
      return;
    }
    if (event.source?.type !== 'window' || event.data?.type !== 'fedibird:vite-assets' || !Array.isArray(event.data.urls)) return;

    // The first page may have loaded before clients.claim(). Never use a
    // message as authority to fetch anything outside this release.
    const urls = [...new Set(event.data.urls)].filter(url => assets.has(url));
    async function warm() {
      while (urls.length) await load(urls.pop()).catch(() => {});
    }
    event.waitUntil(Promise.all(Array.from({ length: 4 }, warm)));
  });

  self.addEventListener('activate', event => {
    const keep = new Set(Array.from(assets, ([url, digest]) => key(url, digest)));
    event.waitUntil(open().then(async cache => {
      const stale = (await cache.keys()).filter(request => !keep.has(request.url));
      await Promise.all(stale.map(request => cache.delete(request)));
    }).catch(() => {}));
  });
}

export function buildViteWorker(worker, path) {
  if (!isAbsolute(path) || !lstatSync(path).isFile()) throw new Error('Expected an absolute staged manifest file');
  const bytes = readFileSync(path);
  if (basename(path) !== createHash('sha256').update(bytes).digest('hex') + '.json') {
    throw new Error('Invalid staged manifest digest');
  }
  const entries = [...validateManifest(JSON.parse(bytes))];
  for (const [file, digest] of entries) {
    if (typeof digest !== 'string' || !/^sha256-[A-Za-z0-9+/]{43}=$/.test(digest) ||
        Buffer.from(digest.slice(7), 'base64').toString('base64') !== digest.slice(7)) {
      throw new Error(`Invalid Vite integrity: ${file}`);
    }
  }

  return `${worker}\n;(${installViteAssets})(${JSON.stringify(entries)});\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4) throw new Error('Usage: node script/build_vite_worker.mjs MANIFEST NEW_WORKER');
  const worker = buildViteWorker(readFileSync('public/sw.js', 'utf8'), process.argv[2]);
  writeFileSync(process.argv[3], worker, { flag: 'wx' });
}
