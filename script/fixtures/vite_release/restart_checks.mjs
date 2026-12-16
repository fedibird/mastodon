import assert from 'node:assert/strict';

import { waitForWorkerCondition } from './worker_checks.mjs';

// Stop the worker without unregistering it or clearing origin storage.
export async function checkRestart(browser, origin, disconnect) {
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
    await worker.evaluate(() => {
      const remove = Cache.prototype.delete;
      Cache.prototype.delete = function (key, options) {
        if (key === '/') return Promise.reject(new Error('Simulated home deletion failure'));
        return remove.call(this, key, options);
      };
    });
    assert.equal(await page.evaluate(async () => (await fetch('/auth/sign_out', { method: 'POST' })).status), 204);
    assert(await page.evaluate(saved), 'Expected a stale document on disk');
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
