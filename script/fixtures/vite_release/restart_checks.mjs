import assert from 'node:assert/strict';

import { waitForWorkerCondition } from './worker_checks.mjs';

// Stop the worker without unregistering it or clearing origin storage.
export async function checkRestart(browser, origin, disconnect) {
  await restartScenario(browser, origin, disconnect, false);
  await restartScenario(browser, origin, disconnect, true);
}

async function restartScenario(browser, origin, disconnect, rollback) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const workerReady = context.waitForEvent('serviceworker');
    await page.goto(origin);
    const worker = await workerReady;
    const session = await context.newCDPSession(page);
    await session.send('ServiceWorker.enable');
    const saved = async () => Boolean(await caches.match('/', { cacheName: 'mastodon-web' }));
    await waitForWorkerCondition(page, saved);

    // Only the disposable worker sees the simulated Cache Storage error.
    await worker.evaluate(block => {
      const remove = Cache.prototype.delete;
      const put = Cache.prototype.put;
      Cache.prototype.delete = function (key, options) {
        if (key === '/') return Promise.reject(new Error('Simulated home deletion failure'));
        return remove.call(this, key, options);
      };
      Cache.prototype.put = function (key, response) {
        if (block && key === '/') return Promise.reject(new Error('Simulated home overwrite failure'));
        return put.call(this, key, response);
      };
    }, !rollback);
    assert.equal(await page.evaluate(async () => (await fetch('/auth/sign_out', { method: 'POST' })).status), 204);

    async function stopWorker() {
      const stopped = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Worker did not stop')), 10000);
        function onUpdate({ versions }) {
          if (versions.some(version => version.scriptURL === origin + '/sw.js' && version.runningStatus === 'stopped')) {
            session.off('ServiceWorker.workerVersionUpdated', onUpdate);
            clearTimeout(timer);
            resolve();
          }
        }
        session.on('ServiceWorker.workerVersionUpdated', onUpdate);
      });
      await Promise.all([stopped, session.send('ServiceWorker.stopAllWorkers')]);
    }

    if (rollback) {
      // A pre-marker worker only sees Cache Storage. Exercise its exact
      // fallback lookup and replacement without clearing the origin's DB.
      assert.deepEqual(await page.evaluate(async () => {
        const root = await (await caches.open('mastodon-web')).match('/');
        return [root.status, (await root.text()).length];
      }), [503, 0], 'Legacy fallback could still serve the signed-out home');

      await page.evaluate(async () => {
        const web = await caches.open('mastodon-web');
        await web.delete('/');
        await web.put('/', new Response('<script id="initial-state">{"meta":{"me":"2","access_token":"replacement"}}</script>'));
      });
      await stopWorker();
      disconnect(true);
      assert.equal(await page.evaluate(async () => (await (await fetch('/web/home')).text()).includes('"me":"2"')),
        true, 'Re-upgrade discarded the replacement session');
      assert(await page.evaluate(saved));
      process.stdout.write('Verified legacy fallback refusal and offline recovery of a replacement home after re-upgrade\n');
      return;
    }

    assert(await page.evaluate(saved), 'Expected a stale document on disk');
    await stopWorker();
    disconnect(true);
    const offline = () => page.evaluate(() => fetch('/web/home').then(() => true, () => false));
    assert.equal(await offline(), false, 'Restart exposed the signed-out home');
    assert.equal(await page.evaluate(saved), false, 'Restart did not retry deletion');

    disconnect(false);
    await page.goto(origin + '/web/home');
    await waitForWorkerCondition(page, saved);
    await stopWorker();
    disconnect(true);
    assert(await offline(), 'A later online session must be able to save a new home');
    process.stdout.write('Verified failed sign-out deletion across a worker restart and subsequent online recovery\n');
  } finally {
    disconnect(false);
    await context.close();
  }
}
