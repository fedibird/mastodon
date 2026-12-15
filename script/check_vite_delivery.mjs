// Exercise the optional Nginx include on loopback, with a fresh staged build.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { chromium } from 'playwright-core';

import { stageViteAssets } from './stage_vite_assets.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function checkHTTP(origin, chunks, manifest) {
  for (const { file, integrity } of Object.values(chunks)) {
    const res = await fetch(origin + '/vite/' + file, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 200, file);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    if (file.endsWith('.js')) assert.match(res.headers.get('content-type'), /^(application|text)\/javascript\b/);
    if (file.endsWith('.css')) assert.match(res.headers.get('content-type'), /^text\/css\b/);
    assert.equal('sha256-' + createHash('sha256').update(await res.bytes()).digest('base64'), integrity, file);
  }

  // Check the gzip and conditional GET paths used by the sample HTTPS server.
  const entry = Object.values(chunks).find(chunk => chunk.isEntry && chunk.name === 'application');
  const url = origin + '/vite/' + entry.file;
  const res = await fetch(url, { headers: { 'Accept-Encoding': 'gzip' }, signal: AbortSignal.timeout(5000) });
  assert.equal(res.headers.get('content-encoding'), 'gzip');
  assert.equal('sha256-' + createHash('sha256').update(await res.bytes()).digest('base64'), entry.integrity);
  const modified = res.headers.get('last-modified');
  assert(modified);
  const cached = await fetch(url, { headers: { 'If-Modified-Since': modified }, signal: AbortSignal.timeout(5000) });
  assert.equal(cached.status, 304);
  assert.equal(cached.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(cached.headers.get('access-control-allow-origin'), '*');

  for (const path of ['assets/missing-12345678.js', 'assets/plain.js', 'assets/link-12345678.js', '.vite/manifest.json', 'manifests/' + basename(manifest)]) {
    const res = await fetch(origin + '/vite/' + path, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 404, path);
    assert.equal(res.headers.get('cache-control'), 'no-store', path);
    await res.body.cancel();
  }
}

async function checkBrowser(origin, chunks) {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  const app = createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html lang="ja"><link rel="icon" href="data:,"><script id="initial-state" type="application/json">{"meta":{"locale":"ja"}}</script></html>');
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    const responses = new Set();
    page.on('response', res => {
      if (res.status() === 200) responses.add(res.url());
    });
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://127.0.0.1:' + await listen(app));
    for (const name of ['locale_ja', 'default']) {
      const { file, integrity } = Object.values(chunks).find(chunk => chunk.isEntry && chunk.name === name);
      const url = origin + '/vite/' + file;
      for (const valid of [true, false]) {
        const loaded = await page.evaluate(({ url, integrity, valid }) => new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('Timed out loading ' + url)), 10000);
          function finish(result) {
            clearTimeout(timeout);
            resolve(result);
          }
          const script = url.endsWith('.js');
          const tag = document.createElement(script ? 'script' : 'link');
          tag.crossOrigin = 'anonymous';
          tag.integrity = valid ? integrity : 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
          tag.onload = () => finish(true);
          tag.onerror = () => finish(false);
          const src = valid ? url : url + '?wrong-integrity';
          if (script) {
            tag.type = 'module';
            tag.src = src;
          } else {
            tag.rel = 'stylesheet';
            tag.href = src;
          }
          document.head.appendChild(tag);
        }), { url, integrity, valid });
        // A network error must not pass the negative SRI check.
        assert(responses.has(valid ? url : url + '?wrong-integrity'), name);
        assert.equal(loaded, valid, name);
      }
    }

    const lazy = chunks['app/javascript/mastodon/features/keyboard_shortcuts/index.js'];
    assert(await page.evaluate(async url => Boolean((await import(url)).default), origin + '/vite/' + lazy.file));
    assert.deepEqual(errors, []);
  } finally {
    app.close();
    await browser.close();
  }
}

const root = mkdtempSync(join(tmpdir(), 'vite-nginx-'));
let server;
try {
  const manifest = stageViteAssets('tmp/vite-build', join(root, 'store'));
  const chunks = JSON.parse(readFileSync(manifest));
  // These files exist on disk. Only correctly named, regular assets may be served.
  const publicVite = join(root, 'store/public/vite');
  mkdirSync(join(publicVite, '.vite'));
  writeFileSync(join(publicVite, '.vite/manifest.json'), '{}');
  writeFileSync(join(publicVite, 'assets/plain.js'), 'unexpected');
  symlinkSync(manifest, join(publicVite, 'assets/link-12345678.js'));

  const snippet = readFileSync('dist/nginx-vite.conf', 'utf8');
  const store = '/home/mastodon/vite-store/public';
  assert(snippet.includes('root ' + store + ';'));
  writeFileSync(join(root, 'vite.conf'), snippet.replace(store, 'store/public'));
  copyFileSync(process.env.NGINX_MIME_TYPES || '/etc/nginx/mime.types', join(root, 'mime.types'));

  const reservation = createServer();
  const port = await listen(reservation);
  reservation.close();
  await once(reservation, 'close');
  const origin = 'http://127.0.0.1:' + port;
  writeFileSync(join(root, 'nginx.conf'), `
    daemon off;
    master_process off;
    pid nginx.pid;
    error_log stderr warn;
    events {}
    http {
      include mime.types;
      gzip on;
      gzip_types application/javascript text/javascript text/css;
      gzip_vary on;
      access_log off;
      client_body_temp_path client;
      proxy_temp_path proxy;
      fastcgi_temp_path fastcgi;
      uwsgi_temp_path uwsgi;
      scgi_temp_path scgi;
      server {
        listen 127.0.0.1:${port};
        include vite.conf;
        location / { return 418; }
      }
    }`);

  server = spawn(process.env.NGINX_BIN || 'nginx', ['-p', root + '/', '-e', 'stderr', '-c', 'nginx.conf'], { stdio: 'inherit' });
  await once(server, 'spawn');
  for (let attempt = 0; ; attempt++) {
    assert.equal(server.exitCode, null, 'Nginx exited during startup');
    const res = await fetch(origin, { method: 'HEAD', signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (res?.status === 418) break;
    assert(attempt < 50, 'Nginx did not start');
    await delay(100);
  }

  await checkHTTP(origin, chunks, manifest);
  await checkBrowser(origin, chunks);
  process.stdout.write(`Verified Nginx delivery of ${Object.keys(chunks).length} Vite records, cache headers, 404s, cross-origin SRI and lazy loading\n`);
} finally {
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    server.kill();
    await once(server, 'exit');
  }
  rmSync(root, { recursive: true, force: true });
}
