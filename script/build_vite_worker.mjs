// Build an optional same-origin /sw.js alongside the Webpacker output.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateManifest } from './stage_vite_assets.mjs';

// Embedded verbatim in the classic worker. No imports or outer bindings.
function installViteAssets(entries) {
  // The Webpacker install handler reads this when the install event fires.
  self.fedibirdViteAssets = { firstInstall, navigate, signOut };
  const webpacker = entries === null;
  const assets = new Map((entries || []).map(([file, digest]) => [self.location.origin + '/vite/' + file, digest]));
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

  function references(html) {
    const urls = [];
    const attributes = html.matchAll(/\s(?:src|href)\s*=\s*["']([^"']+)["']/gi);
    for (const [, value] of attributes) {
      if (!value.includes('/vite/assets/')) continue;

      // Rails can emit absolute URLs even for a same-origin asset host.
      let url;
      try {
        url = new URL(value, self.location.origin);
      } catch {
        continue;
      }
      if (url.origin === self.location.origin && url.pathname.startsWith('/vite/assets/') &&
          !/[?#]/.test(url.href)) urls.push(url.href);
    }
    return urls;
  }

  // Only the latest navigation can replace the shared home. Serialize
  // mutations (including logout), never the network requests themselves.
  let firstCache;
  let pending;
  let sequence = 0;
  let confirmed = 0;
  let deletionPending;
  const checking = new Set();
  let mutations = Promise.resolve();
  function mutate(action) {
    const operation = mutations.then(action);
    mutations = operation.catch(() => {});
    return operation;
  }

  // Unregistering a worker does not clear Cache Storage. A new install
  // has no trustworthy session yet, and must not depend on a root fetch.
  async function firstInstall(cache) {
    const web = await cache;
    await web.delete('/');
    firstCache = web;
  }

  function discard() {
    firstCache = undefined;
    clearTimeout(pending?.timer);
    pending = undefined;
  }

  // Outside Cache Storage and the mastodon database (deleted at sign-out).
  // Never copy an account ID, token or document into the marker.
  function deletionMarker(value) {
    let timer;
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('fedibird-vite-home', 1);
      let expired = false;
      let tx;
      timer = setTimeout(() => {
        expired = true;
        reject(new Error('Home state database unavailable'));
        // The browser may have completed the transaction before its
        // completion event reached this worker.
        try {
          tx?.abort();
        } catch {
          // Already finished.
        }
      }, 3000);
      request.onupgradeneeded = () => request.result.createObjectStore('state');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        try {
          if (expired) return;
          const read = value === undefined;
          tx = db.transaction('state', read ? 'readonly' : 'readwrite');
          const store = tx.objectStore('state');
          const action = read ? store.get('pending') : store.put(value, 'pending');
          tx.oncomplete = () => resolve(action.result);
          tx.onabort = () => reject(tx.error);
        } catch (error) {
          reject(error);
        } finally {
          db.close();
        }
      };
    }).finally(() => clearTimeout(timer));
  }

  async function fingerprint(root) {
    const digest = await crypto.subtle.digest('SHA-256', await root.arrayBuffer());
    return btoa(String.fromCharCode(...new Uint8Array(digest)));
  }

  // Never wait for a cold IndexedDB read while holding the mutation queue.
  // Once the worker has mutated the key, in-memory state takes precedence.
  function readMarker() {
    return deletionPending === undefined ? deletionMarker().catch(() => null) : deletionPending;
  }

  // Serialized by mutate(). A rollback can replace the document without
  // knowing about the marker. Only a different, usable home supersedes it.
  async function needsDeletion(cache, marker) {
    if (deletionPending !== undefined) return deletionPending;
    if (marker === null) return null;
    if (typeof marker === 'string') {
      const root = await (await cache).match('/');
      if (root?.status === 200 && await fingerprint(root.clone()) !== marker && session(await root.text())) {
        await deletionMarker(false);
        deletionPending = false;
        return false;
      }
    }
    deletionPending = Boolean(marker);
    return deletionPending;
  }

  async function recordFailedRemoval(cache) {
    let marker = true;
    try {
      const root = await (await cache).match('/');
      if (root) marker = await fingerprint(root);
    } catch {
      // An unreadable document invalidates the whole key.
    }
    await deletionMarker(marker);
  }

  async function removeHome(cache) {
    deletionPending = true;
    // Start the deletion without waiting for a read, digest or database.
    // In parallel, cover interruption while a slow deletion is outstanding.
    const storage = Promise.resolve(cache);
    const remove = storage.then(web => web.delete('/', { ignoreVary: true }));
    const pendingWrite = deletionMarker(true).catch(() => {});
    try {
      await remove;
    } catch (error) {
      // Do not block the fallback overwrite on IndexedDB either. Serialize
      // marker writes so the provisional marker cannot win a later race.
      await Promise.allSettled([
        storage.then(web => web.put('/', new Response(null, { status: 503 }))),
        pendingWrite.then(() => recordFailedRemoval(cache)),
      ]);
      throw error;
    }
    await pendingWrite;
    await deletionMarker(false);
    deletionPending = false;
    return cache;
  }

  async function matchesSession(cache, current) {
    if (!current) return false;
    const saved = await (await cache).match('/');
    if (!saved) return true;
    const before = saved.status === 200 && session(await saved.text());
    return before && before.me === current.me && before.token === current.token;
  }

  function signOut(cache) {
    discard();
    confirmed = ++sequence;
    checking.clear();
    return mutate(() => removeHome(cache)).catch(() => {});
  }

  function session(html) {
    try {
      const state = html.match(/<script\b[^>]*\sid=["']initial-state["'][^>]*>([^<]*)<\/script>/i);
      const { me, access_token: token } = JSON.parse(state[1]).meta;
      if (typeof me === 'string' && me && typeof token === 'string' && token) return { me, token, html };
    } catch {
      // A redirect, invalid document or anonymous home cannot retain a session.
    }
    return null;
  }

  // Cancel only our copy of a stalled body. Never block sign-out behind
  // the network, or interpret a truncated response as a session change.
  async function readHome(root) {
    if (root.status !== 200 || !root.body) return null;
    const reader = root.clone().body.getReader();
    const decoder = new TextDecoder();
    let expired = false;
    const timeout = setTimeout(() => {
      expired = true;
      reader.cancel().catch(() => {});
    }, 30000);
    try {
      let html = '';
      while (!expired) {
        const { done, value } = await reader.read();
        if (expired) break;
        if (done) return session(html + decoder.decode());
        html += decoder.decode(value, { stream: true });
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function validateHome(candidate, root, cache) {
    const after = await readHome(root);
    if (after === undefined) return null;

    const eligible = await mutate(async () => {
      // A superseded response can invalidate an older session, but never
      // override a newer confirmed response or a completed sign-out.
      if (candidate.sequence <= confirmed) return null;
      confirmed = candidate.sequence;
      // A different or unreadable session already requires deletion,
      // regardless of any marker. Compare before touching IndexedDB.
      if (!await matchesSession(cache, after).catch(() => false)) await removeHome(cache);
      return after && candidate.id && pending === candidate;
    });
    if (!eligible) return null;

    const marker = await readMarker();
    return mutate(async () => {
      if (candidate.sequence !== confirmed || pending !== candidate) return null;
      const blocked = await needsDeletion(cache, marker).catch(() => null);
      if (blocked === null) return null;
      const web = blocked ? await removeHome(cache) : await cache;
      if (pending !== candidate) return null;
      if (webpacker) {
        // The Webpacker runtime never sends a Vite post-load report.
        // Only commit a controlled navigation to the rollback build.
        discard();
        if (!/<script\b[^>]*\ssrc=["'][^"']*\/vite\/assets\//i.test(after.html) && /<script\b[^>]*\ssrc=["'][^"']*\/packs\//i.test(after.html)) {
          await web.put('/', root);
        }
        return null;
      }
      return { web, root, required: references(after.html) };
    });
  }

  function navigate(event, network, cache) {
    discard();
    const id = event.request.mode === 'navigate' && event.resultingClientId;
    const candidate = { id, sequence: ++sequence };
    pending = candidate;
    const online = network.then(response => {
      if (candidate.sequence <= confirmed) return response;
      if (pending === candidate) candidate.timer = setTimeout(discard, 30000);
      candidate.ready = validateHome(candidate, response.clone(), cache)
        .finally(() => checking.delete(candidate.ready));
      checking.add(candidate.ready);
      return response;
    });
    event.waitUntil(online.then(() => candidate.ready).catch(() => {}));
    event.respondWith(online.catch(async () => {
      // Only responses that already received headers can have session
      // changes to apply. Each has an independent body deadline.
      await Promise.allSettled([...checking]);
      const marker = await readMarker();
      return mutate(async () => {
        if (candidate.sequence < confirmed) return undefined;
        const blocked = await needsDeletion(cache, marker).catch(() => null);
        if (blocked === null) return undefined;
        if (blocked) {
          await removeHome(cache).catch(() => {});
          return undefined;
        }
        return (await cache).match('/');
      });
    }));
  }

  // The initial page was not a controlled navigation. Use its post-load
  // report once, only while no navigation or sign-out has intervened.
  async function firstHome(source, reported) {
    if (!firstCache || !source.id || !reported.some(url => assets.has(url) && url.endsWith('.js'))) return;
    const url = new URL(source.url);
    if (url.origin !== self.location.origin || !/^\/(?:web(?:\/.*)?)?$/.test(url.pathname)) return;

    const web = firstCache;
    firstCache = undefined;
    const candidate = { id: source.id, sequence: ++sequence, initial: true };
    pending = candidate;
    candidate.timer = setTimeout(discard, 30000);
    candidate.ready = fetch('/', {
      credentials: 'include', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(30000),
    }).then(root => validateHome(candidate, root, web)).catch(() => null);
    await saveHome(candidate, reported);
  }

  // The existing post-load report proves the application ran in this
  // document. A stylesheet can still have failed without blocking JS.
  async function saveHome(candidate, reported) {
    const home = await candidate.ready;
    if (!home || pending !== candidate) return;
    if (candidate.initial) {
      // The server may already be serving another release or theme.
      const required = home.required.filter(url => /\.(js|css)$/.test(url));
      if (!required.some(url => url.endsWith('.js')) ||
          required.some(url => !assets.has(url) || !reported.includes(url))) return;
    }
    const urls = [...new Set([...home.required, ...reported])].filter(url => typeof url === 'string' &&
      url.startsWith(self.location.origin + '/vite/assets/') && /\.(js|css)$/.test(url));
    if (!urls.length) return;

    const waiting = self.registration.waiting;
    const cached = new Set((await (await open()).keys()).map(request => request.url));
    for (const url of urls) {
      const digest = assets.get(url) || (waiting && await waitingDigest(waiting, url));
      if (!digest || !cached.has(key(url, digest))) return;
    }
    await mutate(async () => {
      if (pending !== candidate || waiting !== self.registration.waiting) return;
      discard();
      await home.web.put('/', home.root);
    });
  }

  // Leave pack delivery to the base worker. Do not prune Vite assets
  // required by old tabs or by a subsequent switch back to Vite.
  if (webpacker) return;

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
    const candidate = pending;
    const warmed = Promise.all(Array.from({ length: 4 }, warm));
    event.waitUntil(warmed.then(async () => {
      if (!candidate) await firstHome(event.source, event.data.urls);
      else if (candidate.id && candidate.id === event.source.id) await saveHome(candidate, event.data.urls);
    }).catch(() => {}));
  });

  self.addEventListener('activate', event => {
    const keep = new Set(Array.from(assets, ([url, digest]) => key(url, digest)));
    event.waitUntil(open().then(async cache => {
      // A replacement can activate before any tab visits its home. Defer
      // pruning until a later activation if the saved home still needs a
      // different generation. Never persist a second copy of the document.
      const root = await caches.match('/', { cacheName: 'mastodon-web' });
      if (root) {
        if (references(await root.text()).some(url => !assets.has(url))) return;
      }
      const stale = (await cache.keys()).filter(request => !keep.has(request.url));
      await Promise.all(stale.map(request => cache.delete(request)));
    }).catch(() => {}));
  });
}

export function buildWebpackerRollbackWorker(worker) {
  return `${worker}\n;(${installViteAssets})(null);\n`;
}

// offline-plugin snapshots its lists synchronously, before entry.js runs.
// Its install handler waits for every fetch before consuming any body.
// An installing Chromium worker can exhaust its request slots on no-store
// responses. Vite entrances need neither of the legacy precache passes.
export function prepareEntranceWorker(worker) {
  if (!worker.includes('__wpo')) return worker;
  const end = worker.indexOf('\n') + 1;
  const header = worker.slice(0, end);
  const match = /^var __wpo = (.+);\r?\n$/.exec(header);
  const assets = match && JSON.parse(match[1]).assets;
  if (!Array.isArray(assets?.main) || !Array.isArray(assets?.additional)) {
    throw new Error('Unexpected offline-plugin configuration');
  }

  return header + `if (new URL(self.location.href).searchParams.get('entrance') === '1') {
  __wpo.assets.main = [];
  __wpo.assets.additional = [];
}
` + worker.slice(end);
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

  return `${prepareEntranceWorker(worker)}\n;(${installViteAssets})(${JSON.stringify(entries)});\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4) throw new Error('Usage: node script/build_vite_worker.mjs MANIFEST|--webpacker NEW_WORKER');
  const base = readFileSync('public/sw.js', 'utf8');
  const worker = process.argv[2] === '--webpacker' ? buildWebpackerRollbackWorker(base) : buildViteWorker(base, process.argv[2]);
  writeFileSync(process.argv[3], worker, { flag: 'wx' });
}
