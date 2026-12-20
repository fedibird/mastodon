// Run from a clean, Streaming-only checkout with an isolated Redis service.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import redis from 'redis';
import WebSocket from 'ws';

const require = createRequire(import.meta.url);
for (const name of ['webpack', 'jest', 'react']) {
  assert.throws(() => require.resolve(name), { code: 'MODULE_NOT_FOUND' }, `Unexpected WebUI dependency: ${name}`);
}

const port = Number(process.env.STREAMING_TEST_REDIS_PORT);
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, 'Set STREAMING_TEST_REDIS_PORT');
assert.ok(!existsSync('.env.production'), 'Run outside a configured deployment');

const namespace = randomUUID();
const host = '127.0.0.1';
const serverPort = '4027';
const channel = `${namespace}:timeline:hashtag:workspace`;
const publisher = redis.createClient({ host: '127.0.0.1', port });
const pubsub = promisify(publisher.pubsub).bind(publisher);
const server = spawn(process.execPath, ['./streaming/index.js'], {
  stdio: 'inherit',
  env: {
    NODE_ENV: 'production',
    STREAMING_CLUSTER_NUM: '1',
    LOG_LEVEL: 'error',
    REDIS_NAMESPACE: namespace,
    REDIS_PORT: String(port),
    BIND: host,
    PORT: serverPort,
  },
});

// Stop the worker even if the Redis client emits an uncaught connection error.
process.once('exit', () => {
  if (server.exitCode === null && server.signalCode === null) server.kill('SIGTERM');
});

async function waitFor(predicate, label) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    assert.equal(server.exitCode ?? server.signalCode, null, 'Streaming exited early');
    if (await predicate()) return;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function subscribers(count) {
  await waitFor(async () => Number((await pubsub('NUMSUB', channel))[1]) === count, `${count} subscribers`);
}

try {
  await waitFor(async () => {
    try {
      const response = await fetch(`http://${host}:${serverPort}/api/v1/streaming/health`, { signal: AbortSignal.timeout(1000) });
      return response.ok && await response.text() === 'OK';
    } catch {
      return false;
    }
  }, 'Streaming health');
  for (const payload of ['before-reconnect', 'after-reconnect']) {
    const ws = new WebSocket(`ws://${host}:${serverPort}/api/v1/streaming`);
    try {
      await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
      ws.send(JSON.stringify({ type: 'subscribe', stream: 'hashtag', tag: 'workspace' }));
      await subscribers(1);
      const received = once(ws, 'message', { signal: AbortSignal.timeout(5000) });
      publisher.publish(channel, JSON.stringify({ event: 'delete', payload }));
      const [data] = await received;
      assert.deepEqual(JSON.parse(data.toString()), { stream: ['hashtag', 'workspace'], event: 'delete', payload });
    } finally {
      ws.terminate();
    }
    await subscribers(0);
  }
  console.log('Verified Streaming-only startup, delivery, disconnect and resubscription');
} finally {
  publisher.end(true);
  server.kill('SIGTERM');
}
