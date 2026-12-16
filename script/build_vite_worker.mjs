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

  function cacheable(response) {
    const policy = (response.headers.get('cache-control') || '').toLowerCase().split(',').map(value => value.split('=')[0].trim());
    return response.status === 200 && policy.includes('public') && policy.includes('immutable') &&
      !policy.some(value => ['private', 'no-store', 'no-cache'].includes(value));
  }

  async function load(url, digest = assets.get(url)) {
    const cache = await open().catch(() => null);
    const hit = await cache?.match(key(url, digest)).catch(() => null);
    if (hit) return hit;

    const response = await fetch(url, { credentials: 'omit', redirect: 'error', integrity: digest });
    if (cache && cacheable(response)) {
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

  // A second update can replace the waiting worker while the saved HTML
  // still points to the previous target. Its hash-named URL and digest live
  // together in the cache key. Never use a stored digest for a network fetch.
  async function previousAsset(url) {
    const cache = await open();
    const matches = await cache.keys(url, { ignoreSearch: true });
    if (matches.length !== 1) return null;

    const [stored] = matches;
    const prefix = url + '?integrity=sha256-';
    if (!stored.url.startsWith(prefix)) return null;
    const hit = await cache.match(stored);
    if (hit?.type !== 'basic' || hit.url !== url || !cacheable(hit)) return null;

    const hash = await crypto.subtle.digest('SHA-256', await hit.clone().arrayBuffer());
    return prefix + btoa(String.fromCharCode(...new Uint8Array(hash))) === stored.url ? hit : null;
  }

  async function loadOther(request, waiting) {
    const digest = waiting && await waitingDigest(waiting, request.url);
    if (digest) return load(request.url, digest);

    // Preserve normal pass-through online. Only recover a verified response
    // on a rejected fetch, never in place of an HTTP error response.
    try {
      return await fetch(request);
    } catch (error) {
      const hit = await previousAsset(request.url).catch(() => null);
      if (hit) return hit;
      throw error;
    }
  }

  self.addEventListener('fetch', event => {
    const { request } = event;
    if (request.method !== 'GET' || request.headers.has('authorization') ||
        request.headers.has('range') || !['script', 'style', 'font', 'image', 'worker'].includes(request.destination)) return;

    if (assets.has(request.url)) {
      event.respondWith(load(request.url));
      return;
    }

    const url = new URL(request.url);
    if (url.origin === self.location.origin && !/[?#]/.test(request.url) &&
        /^\/vite\/assets\/[\w.-]+-[\w-]{8}\.[a-z0-9]+$/i.test(url.pathname)) {
      event.respondWith(loadOther(request, self.registration.waiting));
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
      // A replacement can activate before any tab visits its home. Defer
      // pruning until a later activation if the saved home still needs a
      // different generation. Never persist a second copy of the document.
      const root = await caches.match('/', { cacheName: 'mastodon-web' });
      if (root) {
        const references = (await root.text()).matchAll(/\s(?:src|href)\s*=\s*["']([^"']+)["']/gi);
        for (const [, value] of references) {
          if (!value.includes('/vite/assets/')) continue;

          // Rails can emit absolute URLs even for a same-origin asset host.
          let url;
          try {
            url = new URL(value, self.location.origin);
          } catch {
            continue;
          }
          if (url.origin === self.location.origin && url.pathname.startsWith('/vite/assets/') &&
              !/[?#]/.test(url.href) && !assets.has(url.href)) return;
        }
      }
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
