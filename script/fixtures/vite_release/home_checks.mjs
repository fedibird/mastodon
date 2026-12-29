// Control response order and the worker clock independently of the browser.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

// The browser restart check exercises real IndexedDB. Keep these ordering
// tests independent of browser scheduling.
function homeDatabase() {
  let pending = false;
  return {
    open() {
      const request = {
        result: {
          close() {},
          transaction() {
            const tx = {
              objectStore: () => ({
                get: () => ({ result: pending }),
                put(value) {
                  pending = value;
                  return { result: 'pending' };
                },
              }),
            };
            queueMicrotask(() => tx.oncomplete());
            return tx;
          },
        },
      };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
}

// A cold marker read must not hold the mutation queue. Keep the first
// IndexedDB request suspended until the old document has been removed.
async function checkColdInvalidation(source, offline, logout) {
  const self = { location: { origin: 'https://example.test' }, addEventListener() {} };
  const database = homeDatabase();
  const started = Promise.withResolvers();
  const open = database.open;
  database.open = () => {
    database.open = open;
    const request = {};
    started.resolve(request);
    return request;
  };
  runInNewContext(source, {
    self, URL, Response, TextDecoder, crypto, btoa, indexedDB: database, clearTimeout,
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
  });
  const home = token => new Response(`<script id="initial-state">{"meta":{"me":"1","access_token":"${token}"}}</script><script src="/packs/app.js"></script>`);
  let saved = home('old');
  const removed = Promise.withResolvers();
  const cache = Promise.resolve({
    match: async () => saved?.clone(),
    delete: async () => {
      saved = undefined;
      removed.resolve();
    },
    put: async (_, root) => {
      saved = root;
    },
  });
  function visit(network) {
    const event = {
      resultingClientId: 'tab',
      request: { mode: 'navigate' },
      waitUntil(task) {
        this.done = task;
      },
      respondWith(task) {
        this.response = task;
      },
    };
    self.fedibirdViteAssets.navigate(event, network, cache);
    return event;
  }
  const earlier = visit(offline ? Promise.reject(new Error('offline')) : Promise.resolve(home('old')));
  const request = await started.promise;
  const invalidated = logout ? self.fedibirdViteAssets.signOut(cache) : visit(Promise.resolve(home('new'))).done;
  await Promise.race([removed.promise, delay(1000).then(() => assert.fail('Deletion waited for an earlier marker read'))]);
  request.onerror();
  await Promise.all([earlier.done, invalidated]);
  if (offline) assert.equal(await earlier.response, undefined);
  assert.equal(saved, undefined, 'A superseded navigation restored a stale home');
}

export async function checkHomeRaces(source) {
  await checkColdInvalidation(source, true, true);
  await checkColdInvalidation(source, false, true);
  await checkColdInvalidation(source, false, false);
  process.stdout.write('Verified logout and session changes during blocked marker reads\n');

  const self = { location: { origin: 'https://example.test' }, addEventListener() {} };
  const timers = new Set();
  const database = homeDatabase();
  runInNewContext(source, {
    self, URL, Response, TextDecoder, crypto, btoa, indexedDB: database,
    setTimeout(fn, ms) {
      assert([3000, 30000].includes(ms));
      timers.add(fn);
      return fn;
    },
    clearTimeout: fn => timers.delete(fn),
  });
  const { navigate, signOut } = self.fedibirdViteAssets;
  const home = token => new Response(`<script id="initial-state">{"meta":{"me":"1","access_token":"${token}"}}</script>`);
  let saved = home('old');
  let failDelete = false;
  const cache = Promise.resolve({
    match: async () => saved?.clone(),
    delete: async () => {
      if (failDelete) throw new Error('Cache delete failed');
      saved = undefined;
    },
    put: async (_, root) => {
      if (failDelete) throw new Error('Cache overwrite failed');
      saved = root;
    },
  });
  function visit(id, network) {
    const event = {
      resultingClientId: id,
      request: { mode: 'navigate' },
      waitUntil(task) {
        this.done = task;
      },
      respondWith(task) {
        this.response = task;
      },
    };
    navigate(event, network, cache);
    return event;
  }

  // A blocked cold-start read must time out without serving the home.
  // A transient read failure must not evict a valid session either.
  const open = database.open;
  database.open = () => ({});
  const blocked = visit('blocked', Promise.reject(new Error('offline')));
  await new Promise(resolve => setImmediate(resolve));
  for (const expire of [...timers]) expire();
  assert.equal(await blocked.response, undefined);
  database.open = () => {
    throw new Error('IndexedDB unavailable');
  };
  const same = visit('same', Promise.resolve(home('old')));
  await same.done;
  assert(saved, 'Lost a matching home during an online marker read failure');
  assert.equal(await visit('still-blocked', Promise.reject(new Error('offline'))).response, undefined);
  database.open = open;
  const retry = visit('retry', Promise.reject(new Error('offline')));
  assert.equal(await (await retry.response).text(), await home('old').text());

  // X is superseded before receiving its headers. Y fails after X has
  // received a different session. Neither may return the old token.
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const x = visit('x', first.promise);
  const y = visit('y', second.promise);
  first.resolve(home('new'));
  await x.response;
  second.reject(new Error('offline'));
  assert.equal(await y.response, undefined, 'Retained the superseded session');
  await x.done;

  // A storage failure must not make the invalid home readable again
  // after the validation promise leaves the in-flight set.
  saved = home('old');
  failDelete = true;
  const changed = visit('changed', Promise.resolve(home('new')));
  await changed.response;
  const concurrent = visit('concurrent', Promise.reject(new Error('offline')));
  await changed.done;
  const result = await Promise.allSettled([concurrent.response]);
  assert.equal(await visit('next', Promise.reject(new Error('offline'))).response, undefined, 'Exposed an invalid home');
  assert.equal(result[0].status, 'fulfilled');
  assert.equal(result[0].value, undefined);
  failDelete = false;
  assert.equal(await visit('recovered', Promise.reject(new Error('offline'))).response, undefined);
  assert.equal(saved, undefined, 'Missing retry after storage recovery');

  // A stalled body must not hold the mutation queue or evict a usable home.
  saved = home('current');
  const stall = () => Promise.resolve(new Response(new ReadableStream()));
  const slow = visit('slow', stall());
  await slow.response;
  const offline = visit('offline', Promise.reject(new Error('offline')));
  for (const expire of [...timers]) expire();
  await slow.done;
  assert.equal(await (await offline.response).text(), await home('current').text());

  // A delayed older response must not invalidate a newer confirmed session.
  const delayed = Promise.withResolvers();
  const earlier = visit('earlier', delayed.promise);
  const newer = visit('newer', Promise.resolve(home('current')));
  await newer.done;
  delayed.resolve(home('old'));
  await earlier.done;
  assert.equal(await saved.clone().text(), await home('current').text());

  // A cold marker store must not delay the first Cache Storage deletion.
  database.open = () => ({});
  const removing = signOut(cache);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saved, undefined, 'Sign-out waited for IndexedDB before deleting');
  database.open = open;
  for (const expire of [...timers]) expire();
  await removing;
  assert.equal(await visit('cleanup', Promise.reject(new Error('offline'))).response, undefined);
  saved = home('current');

  const last = visit('last', stall());
  await last.response;
  // Keep the network clock frozen while the cache operation completes.
  await Promise.race([signOut(cache), delay(3000, undefined, { ref: false })]);
  assert.equal(saved, undefined, 'Sign-out waited for a stalled response body');
  for (const expire of [...timers]) expire();
  await last.done;
  assert.equal(saved, undefined);
  saved = home('signed-out');
  failDelete = true;
  await signOut(cache);
  assert.equal(await visit('logout-retry', Promise.reject(new Error('offline'))).response, undefined);
  failDelete = false;
  assert.equal(await visit('logout-recovered', Promise.reject(new Error('offline'))).response, undefined);
  assert.equal(saved, undefined);
  process.stdout.write('Verified failed home deletion and recovery after session change and sign-out\n');
  process.stdout.write('Verified overlapping home sessions, body timeout and sign-out during a stalled response\n');
}

// Recreate the worker between visits, keeping only the shared stores.
export async function checkWebpackerRollback(source) {
  const database = homeDatabase();
  const home = (token, path) => new Response(
    `<script id="initial-state">{"meta":{"me":"1","access_token":"${token}"}}</script><script src="/${path}/app.js"></script>`);
  let saved = home('old', 'vite/assets');
  let fail = true;
  const cache = Promise.resolve({
    match: async () => saved?.clone(),
    delete: async () => {
      if (fail) throw new Error('Delete failed');
      saved = undefined;
    },
    put: async (_, root) => {
      if (fail) throw new Error('Overwrite failed');
      saved = root;
    },
  });

  function start() {
    const self = { location: { origin: 'https://example.test' }, addEventListener() {} };
    runInNewContext(source, { self, URL, Response, TextDecoder, crypto, btoa, indexedDB: database, setTimeout, clearTimeout });
    return self.fedibirdViteAssets;
  }
  async function visit(response) {
    const event = {
      resultingClientId: 'page',
      request: { mode: 'navigate' },
      waitUntil(task) {
        this.done = task;
      },
      respondWith(task) {
        this.response = task;
      },
    };
    start().navigate(event, response ? Promise.resolve(response) : Promise.reject(new Error('offline')), cache);
    await event.done;
    return event.response;
  }
  await start().signOut(cache);
  assert(saved);
  fail = false;
  assert.equal(await visit(), undefined, 'Served a marked session after rollback');
  assert.equal(saved, undefined);
  await visit(home('current', 'vite/assets'));
  assert.equal(saved, undefined, 'Saved a Vite document without its resource report');
  await visit(home('current', 'packs'));
  assert(saved, 'Missing Webpacker home after online navigation');
  assert.equal(await (await visit()).text(), await home('current', 'packs').text());
  await start().signOut(cache);
  assert.equal(await visit(), undefined);
  process.stdout.write('Verified Webpacker rollback, pending deletion, offline startup and sign-out\n');
}

// Wait for the entire message task, including the final Cache Storage write.
// Observing a failed request alone could miss an erroneous late write.
export async function checkFirstHome(source, release, manifest) {
  const origin = 'https://example.test';
  const urls = [origin + release.entry, origin + release.theme];
  const entries = Object.values(manifest);
  const keys = urls.map(url => {
    const asset = entries.find(item => origin + '/vite/' + item.file === url);
    return { url: url + '?integrity=' + asset.integrity };
  });

  const scenarios = { complete: keys, 'missing JS': keys.slice(1), 'missing CSS': keys.slice(0, 1), 'sign-out': keys };
  for (const [scenario, stored] of Object.entries(scenarios)) {
    let onMessage;
    const self = {
      location: { origin }, registration: {},
      addEventListener(name, handler) {
        if (name === 'message') onMessage = handler;
      },
    };
    const assets = {
      match: async url => stored.some(key => key.url === url) && new Response('stored'),
      keys: async () => stored,
    };
    const response = Promise.withResolvers();
    const requested = Promise.withResolvers();
    runInNewContext(source, {
      self, URL, AbortSignal, TextDecoder, setTimeout, clearTimeout, indexedDB: homeDatabase(),
      caches: { open: async () => assets },
      fetch(path) {
        if (path !== '/') return Promise.reject(new Error('offline'));
        requested.resolve();
        return response.promise;
      },
    });
    let saved;
    const cache = Promise.resolve({
      match: async () => saved,
      delete: async () => {
        saved = undefined;
      },
      put: async (_, body) => {
        saved = body;
      },
    });
    const { firstInstall, signOut } = self.fedibirdViteAssets;
    await firstInstall(cache);
    let done;
    onMessage({
      source: { type: 'window', id: 'first', url: origin + '/' },
      data: { type: 'fedibird:vite-assets', urls },
      waitUntil(task) {
        done = task;
      },
    });
    if (scenario === 'sign-out') {
      await Promise.race([requested.promise, done.then(() => assert.fail('Missing initial root request'))]);
      await signOut(cache);
    }
    response.resolve(new Response(release.html));
    await done;
    assert.equal(await saved?.text(), scenario === 'complete' ? release.html : undefined, scenario);
    await signOut(cache);
  }
  process.stdout.write('Verified first home requires both JS and CSS and cannot undo sign-out\n');
}
