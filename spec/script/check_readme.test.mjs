import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { dump, load } from 'js-yaml';

function checkout(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'readme-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const file of ['README.md', 'Gemfile', '.ruby-version', '.nvmrc', 'package.json', 'streaming/package.json',
    '.github/workflows/check-development.yml', '.github/workflows/check-js-dependencies.yml',
    '.github/workflows/check-compiled-assets.yml']) {
    cpSync(file, join(cwd, file));
  }
  const read = (path = 'README.md') => readFileSync(join(cwd, path), 'utf8');
  const write = (path, content) => writeFileSync(join(cwd, path), content);
  function run(flag, status = 0) {
    const result = spawnSync(process.execPath, [resolve('script/check_readme.mjs'), flag], { cwd, encoding: 'utf8' });
    assert.equal(result.status, status, result.stderr);
    return result.stderr;
  }
  return { read, write, run };
}

test('check rejects stale requirements without editing, write preserves surrounding prose and CRLF', t => {
  const { read, write, run } = checkout(t);
  const original = ('日本語\n' + read() + '\nFooter\n').replace(/\r?\n/g, '\r\n');
  const stale = original.replace(/^\| Ruby \| .*$/m, '| Ruby | 2.5+ |').replace(/^\| Node.js \| .*$/m, '| Node.js | 12+ |');
  write('README.md', stale);
  assert.match(run('--check', 1), /--write/);
  assert.equal(read(), stale);
  run('--write');
  assert.equal(read(), original);
  run('--write');
  run('--check');
  assert.equal(read(), original);
});

test('changes to pins, Ruby bounds, Yarn and separate Streaming constraints reach the table', t => {
  const { read, write, run } = checkout(t);
  write('.ruby-version', '4.0.99\n');
  write('.nvmrc', '42\n');
  write('Gemfile', read('Gemfile').replace(/^ruby .*$/m, "ruby '>= 3.2.1', '< 4.2.0'"));
  const pkg = JSON.parse(read('package.json'));
  pkg.packageManager = 'yarn@4.99.1+sha512.abc123';
  write('package.json', JSON.stringify(pkg));
  write('streaming/package.json', JSON.stringify({ engines: { node: '>=41' } }));
  run('--check', 1);
  run('--write');
  const result = read();
  assert.match(result, /Ruby \| \[4\.0\.99\].*>= 3\.2\.1, < 4\.2\.0/);
  assert.match(result, /Development boot.*4\.0\.99/);
  assert.match(result, /Node\.js \| \[42\].*>=41` \[Streaming\]/);
  assert.match(result, /Yarn \| \[4\.99\.1\]/);
  assert.doesNotMatch(result, /sha512\.abc123/);
  run('--check');
});

test('CI changes stay scoped to the correct job and Rails environment', t => {
  const { read, write, run } = checkout(t);
  const path = '.github/workflows/check-compiled-assets.yml';
  const workflow = load(read(path));
  const job = workflow.jobs.build;
  job.strategy.matrix.include.push({ rails: 'test', ruby: '3.99.1' });
  job.services.postgres.image = 'postgres:99';
  write(path, dump(workflow));
  run('--check', 1);
  run('--write');
  assert.match(read(), /· test .*3\.99\.1.*PostgreSQL 99/);
  assert.doesNotMatch(read(), /· production .*3\.99\.1/);
  assert.doesNotMatch(read(), /Streaming.*PostgreSQL 99/);
});

test('damaged or duplicate markers never trigger a write', t => {
  const { read, write, run } = checkout(t);
  const original = read();
  const begin = '<!-- BEGIN generated:development-environment -->';
  const end = '<!-- END generated:development-environment -->';
  for (const invalid of [original.replace(begin, ''), original + '\n' + end, end + '\n' + begin]) {
    write('README.md', invalid);
    assert.match(run('--write', 1), /markers/);
    assert.equal(read(), invalid);
  }
});

test('incompatible development pins cannot be published by regeneration', t => {
  const { read, write, run } = checkout(t);
  const original = read();
  const pin = read('.ruby-version');
  write('.ruby-version', '2.5.0\n');
  assert.match(run('--write', 1), /conflicts with Gemfile/);
  write('.ruby-version', pin);
  write('.nvmrc', '12\n');
  assert.match(run('--write', 1), /conflicts with engines.node/);
  assert.equal(read(), original);
});

test('unsupported matrices and Gemfile expressions fail before editing', t => {
  const { read, write, run } = checkout(t);
  const original = read();
  const path = '.github/workflows/check-js-dependencies.yml';
  const previous = read(path);
  const workflow = load(previous);
  workflow.jobs.install.strategy.matrix.exclude = [{ node: 99 }];
  write(path, dump(workflow));
  run('--write', 1);
  write(path, previous);
  write('Gemfile', read('Gemfile').replace(/^ruby .*$/m, "ruby ENV.fetch('RUBY')"));
  assert.match(run('--write', 1), /Gemfile/);
  assert.equal(read(), original);
});
