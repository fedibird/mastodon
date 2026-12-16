// Read the private manifests locally. Only public hashed asset paths go over HTTP.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateManifest } from './stage_vite_assets.mjs';

function releaseFiles(paths) {
  assert(paths.length, 'Expected at least one staged manifest');
  const files = new Map();
  for (const path of paths) {
    const bytes = readFileSync(path);
    const id = createHash('sha256').update(bytes).digest('hex');
    assert.equal(basename(path), id + '.json', 'Unexpected manifest digest for ' + path);
    for (const [file, integrity] of validateManifest(JSON.parse(bytes))) {
      assert.match(integrity, /^sha256-[A-Za-z0-9+/]{43}=$/, file);
      if (files.has(file)) assert.equal(files.get(file), integrity, 'Conflicting releases for ' + file);
      files.set(file, integrity);
    }
  }
  return files;
}

export async function checkDistribution(base, paths) {
  const url = new URL(base);
  const local = ['127.0.0.1', '[::1]'].includes(url.hostname);
  assert(url.protocol === 'https:' || (local && url.protocol === 'http:'), 'Expected HTTPS or loopback HTTP');
  assert(!url.username && !url.password && !url.search && !url.hash, 'Unexpected credentials, query or fragment');
  const prefix = url.origin + url.pathname.replace(/\/+$/, '') + '/vite/';
  const files = releaseFiles(paths);
  // One request at a time, including for files shared by several releases.
  for (const [file, integrity] of files) {
    try {
      const res = await fetch(prefix + file, { redirect: 'error', signal: AbortSignal.timeout(15000) });
      try {
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
        assert.equal(res.headers.get('access-control-allow-origin'), '*');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        if (file.endsWith('.js')) assert.match(res.headers.get('content-type'), /^(application|text)\/javascript(?:\s*;|$)/i);
        if (file.endsWith('.css')) assert.match(res.headers.get('content-type'), /^text\/css(?:\s*;|$)/i);
        const hash = createHash('sha256');
        for await (const chunk of res.body) hash.update(chunk);
        assert.equal('sha256-' + hash.digest('base64'), integrity);
      } finally {
        if (!res.bodyUsed) await res.body?.cancel();
      }
    } catch (cause) {
      throw new Error('Vite delivery failed for ' + file, { cause });
    }
  }
  return files.size;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , base, ...paths] = process.argv;
  if (!base || !paths.length) throw new Error('Usage: node script/check_vite_distribution.mjs ASSET_BASE MANIFEST [MANIFEST ...]');
  const count = await checkDistribution(base, paths);
  process.stdout.write(`Verified ${count} distinct assets across ${paths.length} Vite manifests\n`);
}
