import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

import { buildViteWorker } from './build_vite_worker.mjs';
import { stageViteAssets } from './stage_vite_assets.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'vite-stage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'build');
  const store = join(root, 'store');
  const assets = join(store, 'public/vite/assets');
  const manifests = join(store, 'manifests');
  mkdirSync(join(source, 'assets'), { recursive: true });
  mkdirSync(join(source, '.vite'));
  function asset(name, data) {
    const file = 'assets/' + name;
    writeFileSync(join(source, file), data);
    return { file, integrity: 'sha256-' + createHash('sha256').update(data).digest('base64') };
  }
  const manifest = {
    app: { ...asset('app-12345678.js', 'entry'), isEntry: true, dynamicImports: ['lazy'] },
    lazy: asset('lazy-abcdefgh.js', 'old'),
  };
  function stage() {
    writeFileSync(join(source, '.vite/manifest.json'), JSON.stringify(manifest));
    return stageViteAssets(source, store);
  }
  return { source, store, assets, manifests, manifest, asset, stage };
}

test('retains both generations independently of the build and supports replay', t => {
  const { source, assets, manifests, manifest, asset, stage } = fixture(t);
  asset('unlisted-12345678.js', 'extra');
  const old = stage();
  assert.equal(stage(), old);
  manifest.lazy = asset('lazy-ijklmnop.js', 'new');
  const next = stage();
  rmSync(source, { recursive: true });
  assert.notEqual(next, old);
  assert.equal(readdirSync(manifests).length, 2);
  assert.deepEqual(readdirSync(assets).sort(), ['app-12345678.js', 'lazy-abcdefgh.js', 'lazy-ijklmnop.js']);
  for (const [path, expected] of [[old, 'old'], [next, 'new']]) {
    const { lazy } = JSON.parse(readFileSync(path));
    assert.equal(readFileSync(join(assets, '..', lazy.file), 'utf8'), expected);
  }
});

test('a valid new digest cannot replace bytes under an existing URL', t => {
  const { assets, manifests, manifest, asset, stage } = fixture(t);
  stage();
  manifest.lazy = asset('lazy-abcdefgh.js', 'different');
  assert.throws(stage, /collision/);
  assert.equal(readdirSync(manifests).length, 1);
  assert.equal(readFileSync(join(assets, 'lazy-abcdefgh.js'), 'utf8'), 'old');
});

test('verifies every digest before linking files and cleans up after failure', t => {
  const { store, assets, manifests, asset, stage } = fixture(t);
  asset('lazy-abcdefgh.js', 'corrupt');
  assert.throws(stage, /integrity/);
  assert.deepEqual(readdirSync(assets), []);
  assert.deepEqual(readdirSync(manifests), []);
  assert(!readdirSync(store).some(name => name.startsWith('.stage-')));
});

test('rejects unsafe names and missing static, lazy, CSS or asset references', t => {
  const { manifest, stage } = fixture(t);
  for (const field of ['imports', 'dynamicImports', 'css', 'assets']) {
    manifest.lazy[field] = ['missing'];
    assert.throws(stage, new RegExp('Invalid ' + field));
    delete manifest.lazy[field];
  }
  for (const file of ['assets/../secret-abcdefgh.js', 'assets/main.js', '/assets/app-12345678.js']) {
    manifest.lazy.file = file;
    assert.throws(stage, /Invalid hashed Vite path/);
  }
});

test('rejects symlinks in the build and the public output', t => {
  const { source, store, manifest, asset, stage } = fixture(t);
  const file = join(source, manifest.lazy.file);
  rmSync(file);
  symlinkSync(join(source, manifest.app.file), file);
  assert.throws(stage, /regular file/);
  rmSync(file);
  manifest.lazy = asset('lazy-abcdefgh.js', 'old');
  rmSync(join(store, 'public/vite/assets'), { recursive: true });
  symlinkSync(source, join(store, 'public/vite/assets'));
  assert.throws(stage, /directory/);
});

test('keeps the store outside the build directory and the Rails public root', t => {
  const { source, stage } = fixture(t);
  stage();
  for (const path of [source, join(source, 'assets'), 'public', '.']) {
    assert.throws(() => stageViteAssets(source, path), /Unsafe store location/);
  }
});

test('the optional worker accepts only a staged, hash-bound asset list', t => {
  const { manifests, manifest, stage } = fixture(t);
  const path = stage();
  const worker = buildViteWorker('// base worker', path);
  assert(worker.startsWith('// base worker\n'));
  assert(worker.includes(manifest.lazy.file));
  assert(worker.includes(manifest.lazy.integrity));
  assert(!worker.includes('dynamicImports'));
  assert.throws(() => buildViteWorker('', 'manifest.json'), /absolute/);

  const alias = join(manifests, 'alias.json');
  symlinkSync(path, alias);
  assert.throws(() => buildViteWorker('', alias), /manifest file/);

  function invalid() {
    const bytes = JSON.stringify(manifest);
    const name = createHash('sha256').update(bytes).digest('hex') + '.json';
    const file = join(manifests, name);
    writeFileSync(file, bytes);
    return file;
  }
  manifest.lazy.integrity = 'none';
  assert.throws(() => buildViteWorker('', invalid()), /integrity/);
  manifest.lazy.file = '../api/v1/accounts';
  assert.throws(() => buildViteWorker('', invalid()), /hashed Vite path/);
  const renamed = join(manifests, '0'.repeat(64) + '.json');
  writeFileSync(renamed, readFileSync(path));
  assert.throws(() => buildViteWorker('', renamed), /manifest digest/);
});

test('only a Vite entrance skips offline-plugin prefetch before initialization', t => {
  const path = fixture(t).stage();
  const assets = { main: ['legacy.js'], additional: ['emoji.svg'], optional: ['lazy.js'] };
  const base = `var __wpo = ${JSON.stringify({ assets })};\nself.snapshot = JSON.stringify(__wpo.assets);`;
  const built = buildViteWorker(base, path);
  for (const query of ['', '?entrance=0', '?entrance=1', '?other=x&entrance=1']) {
    const self = { location: new URL('https://ui.example.org/sw.js' + query), addEventListener() {} };
    runInNewContext(built, { self, URL });
    const entrance = self.location.searchParams.get('entrance') === '1';
    assert.deepEqual(JSON.parse(self.snapshot), entrance ? { ...assets, main: [], additional: [] } : assets);
    assert.equal(typeof self.fedibirdViteAssets.navigate, 'function');
  }
  assert.throws(() => buildViteWorker('var __wpo = {};\nstart()', path), /offline-plugin/);
});
