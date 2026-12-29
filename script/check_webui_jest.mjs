import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Run from the project root. Discovery and execution must use the same Jest config.
const [listFile, resultFile] = process.argv.slice(2);
const discovered = JSON.parse(readFileSync(listFile, 'utf8'));
const report = JSON.parse(readFileSync(resultFile, 'utf8'));

assert(Array.isArray(discovered) && discovered.length > 0, 'Jest discovered no suites');
const missing = new Set(discovered);
assert.equal(missing.size, discovered.length, 'Duplicate suites in Jest discovery');

// A change to testPathIgnorePatterns must not silently drop WebUI test files.
const tracked = execFileSync('git', ['ls-files', '-z', '--', 'app/javascript'], { encoding: 'utf8' });
for (const file of tracked.split('\0')) {
  if (/\/__tests__\/.*-test\.[jt]sx?$/.test(file)) {
    assert(missing.has(resolve(file)), `Jest did not discover ${file}`);
  }
}

assert.equal(report.success, true, 'Unsuccessful Jest run');
assert.equal(report.wasInterrupted, false, 'Interrupted Jest run');
assert.equal(report.numTotalTestSuites, discovered.length, 'Unexpected suite count');
assert.equal(report.numPassedTestSuites, discovered.length, 'Some suites did not pass');
let count = 0;
for (const suite of report.testResults) {
  assert(missing.delete(suite.name), `Unexpected or duplicate suite: ${suite.name}`);
  assert.equal(suite.status, 'passed', suite.name);
  assert(suite.assertionResults.length > 0, `Empty suite: ${suite.name}`);
  for (const result of suite.assertionResults) {
    assert.equal(result.status, 'passed', `${suite.name}: ${result.fullName}`);
    count++;
  }
}

assert.equal(missing.size, 0, `Missing suite results: ${[...missing].join(', ')}`);
assert.equal(report.numTotalTests, count, 'Incorrect test count');
assert.equal(report.numPassedTests, count, 'Incorrect passed count');
process.stdout.write(`Verified ${discovered.length} suites, ${count} tests\n`);
