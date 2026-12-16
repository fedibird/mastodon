// Control response order and the worker clock independently of the browser.
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';

export async function checkHomeRaces(source) {
  const self = { location: { origin: 'https://example.test' }, addEventListener() {} };
  const timers = new Set();
  runInNewContext(source, {
    self, URL, Response, TextDecoder,
    setTimeout(fn, ms) {
      assert.equal(ms, 30000);
      timers.add(fn);
      return fn;
    },
    clearTimeout: fn => timers.delete(fn),
  });
  const { navigate, signOut } = self.fedibirdViteAssets;
  const home = token => new Response(`<script id="initial-state">{"meta":{"me":"1","access_token":"${token}"}}</script>`);
  let saved = home('old');
  const cache = Promise.resolve({
    match: async () => saved?.clone(),
    delete: async () => {
      saved = undefined;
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

  const last = visit('last', stall());
  await last.response;
  await Promise.race([signOut(cache), new Promise(resolve => setImmediate(resolve))]);
  assert.equal(saved, undefined, 'Sign-out waited for a stalled response body');
  for (const expire of [...timers]) expire();
  await last.done;
  assert.equal(saved, undefined);
  process.stdout.write('Verified overlapping home sessions, body timeout and sign-out during a stalled response\n');
}
