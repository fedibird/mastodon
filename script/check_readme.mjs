import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { load } from 'js-yaml';

// Run at the repository root. Read declarations as data, never evaluate Gemfile.
const read = path => readFileSync(path, 'utf8');
const code = value => '`' + value + '`';
const version = value => {
  assert.match(String(value), /^\d+(?:\.\d+){0,2}$/, 'Expected a literal version');
  return String(value);
};

// Compare numeric components. A major-only Node pin leaves the minor and patch open.
function compare(left, right) {
  const a = version(left).split('.').map(Number);
  const b = version(right).split('.').map(Number);
  return a[0] - b[0] || (a[1] ?? 0) - (b[1] ?? 0) || (a[2] ?? 0) - (b[2] ?? 0);
}

function declaration(gemfile, prefix, format) {
  const lines = gemfile.split('\n').map(line => line.trim()).filter(line => prefix.test(line));
  assert.equal(lines.length, 1, `Expected one Gemfile declaration matching ${prefix}`);
  const match = lines[0].match(format);
  assert(match, `Unsupported Gemfile syntax for ${prefix}`);
  return match.slice(1);
}

function runtimeTable() {
  const gemfile = read('Gemfile');
  const [min, upper] = declaration(gemfile, /^ruby\b/, /^ruby\s+['"]>=\s*([\d.]+)['"],\s*['"]<\s*([\d.]+)['"]$/);
  const gems = ['rails', 'rack', 'sidekiq'].map(name => {
    const [range] = declaration(gemfile, new RegExp(`^gem\\s+['"]${name}['"]`), /^gem\s+['"]\w+['"],\s*['"]~>\s*(\d+\.\d+\.\d+)['"]$/);
    return `${name[0].toUpperCase() + name.slice(1)} ${code('~> ' + range)}`;
  });

  const root = JSON.parse(read('package.json'));
  const streaming = JSON.parse(read('streaming/package.json'));
  const yarn = root.packageManager.match(/^yarn@(\d+\.\d+\.\d+)(?:\+sha\d+\.[a-f0-9]+)?$/);
  assert(yarn, 'Expected a pinned Yarn packageManager');
  const node = version(read('.nvmrc').trim());
  const ruby = version(read('.ruby-version').trim());
  assert.match(ruby, /^\d+\.\d+\.\d+$/, 'Expected an exact .ruby-version');
  assert(compare(ruby, min) >= 0 && compare(ruby, upper) < 0, '.ruby-version conflicts with Gemfile');
  const engines = [root, streaming].map(pkg => {
    const range = pkg.engines.node;
    assert.match(range, /^>=\s*\d+(?:\.\d+){0,2}$/, 'Unsupported engines.node');
    const lower = range.slice(2).trim().split('.').slice(0, node.split('.').length).join('.');
    assert(compare(node, lower) >= 0, '.nvmrc conflicts with engines.node in ' + pkg.name);
    return code(range);
  });

  return [
    '| Runtime | Recommended for development | Declared constraints |',
    '| --- | --- | --- |',
    `| Ruby | [${ruby}](.ruby-version) | ${code('>= ' + version(min) + ', < ' + version(upper))} in [Gemfile](Gemfile) |`,
    `| Node.js | [${node}](.nvmrc) | ${engines[0]} [root](package.json) · ${engines[1]} [Streaming](streaming/package.json) |`,
    `| Yarn | [${yarn[1]}](package.json) | Pinned by ${code('packageManager')} |`,
    '',
    `[Gemfile](Gemfile) constraints include ${gems.join(', ')}.`,
  ];
}

function setup(job, action, key) {
  const steps = job.steps.filter(step => step.uses?.startsWith(action + '@'));
  assert.equal(steps.length, 1, `Expected one ${action} step`);
  return steps[0].with[key];
}

function image(job, name) {
  const tag = job.services[name].image.split('/').pop();
  assert(tag.startsWith(name + ':'), `Unexpected ${name} image`);
  return version(tag.slice(name.length + 1));
}

function ciRows(workflow, jobId, label) {
  const file = `check-${workflow}.yml`;
  const path = '.github/workflows/' + file;
  const job = load(read(path)).jobs[jobId];
  const matrix = job.strategy.matrix;
  const node = setup(job, 'actions/setup-node', 'node-version');
  const results = `https://github.com/fedibird/mastodon/actions/workflows/${file}?query=branch%3Afedibird`;
  const title = `[${label}](${path}) ([results](${results}))`;
  const services = Object.keys(job.services ?? {}).map(name => {
    assert(['postgres', 'redis'].includes(name), `Unexpected service ${name}`);
    return (name === 'postgres' ? 'PostgreSQL ' : 'Redis ') + image(job, name);
  }).join(', ') || '—';
  const row = (scope, ruby, nodes) => `| ${title}${scope} | ${ruby} | ${nodes} | ${services} |`;

  // Support the workflow shapes in this repository. Reject unhandled axes,
  // exclusions or dynamic versions instead of inventing a Cartesian product.
  if (workflow === 'js-dependencies') {
    assert.deepEqual(Object.keys(matrix), ['node']);
    assert.equal(node, '${{ matrix.node }}');
    assert(Array.isArray(matrix.node) && matrix.node.length);
    return [row('', '—', matrix.node.map(version).join(', '))];
  }

  assert.equal(setup(job, 'ruby/setup-ruby', 'ruby-version'), '${{ matrix.ruby }}');
  const pin = version(read('.ruby-version').trim());
  const rubyList = values => {
    assert(Array.isArray(values) && values.length);
    return values.map(value => value === '' ? pin : version(value)).join(', ');
  };
  if (jobId === 'boot') {
    assert.deepEqual(Object.keys(matrix), ['ruby']);
    return [row('', rubyList(matrix.ruby), version(node))];
  }

  assert.deepEqual(Object.keys(matrix), ['include']);
  assert(Array.isArray(matrix.include) && matrix.include.length);
  const groups = new Map();
  for (const entry of matrix.include) {
    assert(Object.keys(entry).every(key => ['rails', 'without', 'ruby'].includes(key)));
    assert(['test', 'production'].includes(entry.rails), 'Unknown Rails environment');
    if (!groups.has(entry.rails)) groups.set(entry.rails, []);
    groups.get(entry.rails).push(Object.hasOwn(entry, 'ruby') ? entry.ruby : '');
  }
  return Array.from(groups, ([env, values]) => row(' · ' + env, rubyList(values), version(node)));
}

function render() {
  return [
    ...runtimeTable(),
    '',
    '| Configured CI job | Ruby | Node.js | Services |',
    '| --- | --- | --- | --- |',
    ...ciRows('development', 'boot', 'Development boot'),
    ...ciRows('compiled-assets', 'build', 'Assets'),
    ...ciRows('js-dependencies', 'install', 'JS install and tests'),
    ...ciRows('js-dependencies', 'streaming', 'Streaming'),
  ];
}

function main() {
  const args = process.argv.slice(2);
  assert(args.length === 1 && ['--check', '--write'].includes(args[0]), 'Use --check or --write');
  const original = read('README.md');
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original.split(newline);
  const begin = '<!-- BEGIN generated:development-environment -->';
  const end = '<!-- END generated:development-environment -->';
  assert(original.split(begin).length === 2 && original.split(end).length === 2,
    'README.md needs exactly one pair of development-environment markers');
  const first = lines.indexOf(begin);
  const last = lines.indexOf(end);
  assert(first >= 0 && first < last,
    'README.md needs exactly one ordered pair of development-environment markers');
  const expected = ['', ...render(), ''];
  const actual = lines.slice(first + 1, last);
  if (expected.join(newline) === actual.join(newline)) return;
  if (args[0] === '--check') {
    const index = expected.findIndex((line, i) => line !== actual[i]);
    const offset = index === -1 ? expected.length : index;
    throw new Error(`README.md:${first + offset + 2} is stale. Run node script/check_readme.mjs --write\nExpected: ${expected[offset] ?? end}`);
  }
  lines.splice(first + 1, last - first - 1, ...expected);
  writeFileSync('README.md', lines.join(newline));
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
