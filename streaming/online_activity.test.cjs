const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { createOnlineActivity } = require('./online_activity');

const env = { ONLINE_ACTIVITY_SOCKET: '/test.sock', ONLINE_ACTIVITY_SECRET: 'a'.repeat(64) };

test('disabled or invalid configuration and anonymous clients do not schedule writes', (t) => {
  const schedule = t.mock.method(global, 'setTimeout');
  for (const config of [{}, { ...env, ONLINE_ACTIVITY_SECRET: '' }, { ...env, ONLINE_ACTIVITY_SOCKET: 'relative' }]) {
    createOnlineActivity(config)('123');
  }
  createOnlineActivity(env)(null);
  assert.equal(schedule.mock.callCount(), 0);
});

test('deduplicates accounts per minute and sends only keyed digests', (t) => {
  const write = t.mock.fn();
  const schedule = t.mock.method(global, 'setTimeout', () => ({ unref() {} }));
  const clock = t.mock.method(Date, 'now', () => 119999);
  const record = createOnlineActivity(env, write);
  record('123');
  record('123');
  record('456');
  clock.mock.mockImplementation(() => 120000);
  record('123');
  assert.equal(schedule.mock.callCount(), 1);
  assert.equal(write.mock.callCount(), 0);
  schedule.mock.calls[0].arguments[0]();
  const [[path, minute, first], [, next, second]] = write.mock.calls.map(call => call.arguments);
  assert.equal(path, '/test.sock');
  assert.equal(minute, 1);
  assert.equal(next, 2);
  assert.equal(first.size, 2);
  assert.equal(second.size, 1);
  assert.equal([...first][0], [...second][0]);
  for (const value of first) assert.match(value, /^[0-9a-f]{64}$/);
});

test('drops overflow and recovers after a failed batch', (t) => {
  const schedule = t.mock.method(global, 'setTimeout', () => ({ unref() {} }));
  t.mock.method(Date, 'now', () => 60000);
  const sizes = [];
  const record = createOnlineActivity(env, (_path, _minute, values) => {
    sizes.push(values.size);
    throw new Error('unavailable');
  });
  for (let i = 0; i < 5000; i++) record(String(i));
  schedule.mock.calls[0].arguments[0]();
  record('123');
  schedule.mock.calls[1].arguments[0]();
  assert.deepEqual(sizes, [4096, 1]);
});

test('forces a stalled socket closed at the deadline even on reentrant command failure', (t) => {
  const redis = require('redis');
  const schedule = t.mock.method(global, 'setTimeout', () => ({ unref() {} }));
  const client = new EventEmitter();
  client.stream = { destroy: t.mock.fn() };
  const tx = {
    pfadd: () => tx,
    expireat: () => tx,
    exec: t.mock.fn(),
  };
  client.multi = () => tx;
  client.end = t.mock.fn(() => tx.exec.mock.calls[0].arguments[0](new Error('closed')));
  t.mock.method(redis, 'createClient', () => client);

  createOnlineActivity(env)('123');
  schedule.mock.calls[0].arguments[0]();
  client.emit('ready');
  assert.equal(tx.exec.mock.callCount(), 1);
  assert.equal(client.stream.destroy.mock.callCount(), 0);
  const [deadline, delay] = schedule.mock.calls[1].arguments;
  assert.equal(delay, 500);
  deadline();
  client.emit('error', new Error('late'));
  assert.equal(client.end.mock.callCount(), 1);
  assert.equal(client.stream.destroy.mock.callCount(), 1);
});
