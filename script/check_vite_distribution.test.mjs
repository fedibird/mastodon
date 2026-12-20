import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { checkDistribution } from './check_vite_distribution.mjs';

const old = 'old-12345678.js';
const next = 'new-12345678.js';
const shared = 'theme-12345678.css';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'vite-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function release(name, content = name) {
    const entry = (file, body) => ({
      isEntry: true, file: 'assets/' + file, integrity: 'sha256-' + createHash('sha256').update(body).digest('base64'),
    });
    const bytes = JSON.stringify({ app: entry(name, content), theme: entry(shared, shared) });
    const path = join(root, createHash('sha256').update(bytes).digest('hex') + '.json');
    writeFileSync(path, bytes);
    return path;
  }
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const name = req.url.split('/').pop();
    const mode = req.url.split('/')[1];
    const mime = name.endsWith('.css') ? 'text/css' : 'text/javascript; charset=utf-8';
    if (mode === 'redirect') {
      res.writeHead(302, { Location: '/unexpected' });
      res.end();
      return;
    }
    res.writeHead(mode === 'missing' && name === old ? 404 : 200, {
      'Content-Type': mode === 'mime' ? 'text/html' : mime,
      'Cache-Control': mode === 'cache' ? 'private' : 'public, max-age=31536000, immutable',
      'Access-Control-Allow-Origin': mode === 'cors' ? 'null' : '*',
      'X-Content-Type-Options': 'nosniff',
      'Content-Encoding': 'gzip',
    });
    res.end(gzipSync(mode === 'modified' ? name + '!' : name));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { base: 'http://127.0.0.1:' + server.address().port, release, requests };
}

test('checks both generations with a CDN prefix and fetches shared bytes once', async t => {
  const { base, release, requests } = await fixture(t);
  assert.equal(await checkDistribution(base + '/prefix/', [release(next), release(old)]), 3);
  assert.deepEqual(requests, [next, shared, old].map(name => '/prefix/vite/assets/' + name));
});

test('rejects conflicting releases and modified manifests before the first request', async t => {
  const { base, release, requests } = await fixture(t);
  const path = release(next);
  await assert.rejects(checkDistribution(base, [path, release(next, 'different')]), /Conflicting releases/);
  writeFileSync(path, '{}');
  await assert.rejects(checkDistribution(base, [release(old), path]), /manifest digest/);
  assert.deepEqual(requests, []);
});

test('rejects bad headers, changed bodies, missing rollback files and redirects', async t => {
  const { base, release, requests } = await fixture(t);
  for (const mode of ['mime', 'cache', 'cors', 'modified', 'redirect', 'missing']) {
    const paths = [release(next), release(old)];
    await assert.rejects(checkDistribution(base + '/' + mode, paths), error =>
      error.message.endsWith(mode === 'missing' ? old : next));
  }
  assert(!requests.includes('/unexpected'));
});

test('rejects plaintext remote URLs, credentials, query strings and fragments', async () => {
  await assert.rejects(checkDistribution('http://example.invalid', []), /Expected HTTPS/);
  for (const base of ['https://user@example.invalid', 'https://example.invalid/?q', 'https://example.invalid/#fragment']) {
    await assert.rejects(checkDistribution(base, []), /Unexpected credentials/);
  }
});
