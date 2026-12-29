// Run only inside a disposable Linux network namespace with loopback up.
'use strict';

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const fromStreaming = require('node:module').createRequire(path.resolve('streaming/index.js'));
const WebSocket = fromStreaming('ws');

assert.notEqual(process.getuid(), 0);
assert.deepEqual(fs.readdirSync('/sys/class/net'), ['lo']);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-roll-'));
const front = 18400, blue = 18401, green = 18402, redisPort = 18403;
const api = '/api/v1/streaming';
const workers = [];
const connections = [];
let closing = false;
let lost = 0;
let probes = 0;

function run(cmd, args, env = {}) {
  const child = spawn(cmd, args, {
    cwd: dir, env: { PATH: process.env.PATH, ...env },
    stdio: ['ignore', 'ignore', 'inherit'], detached: true,
  });
  workers.push(child);
  return child;
}

async function until(fn, what) {
  for (let i = 0; i < 100; i++) {
    if (await fn()) return;
    await delay(50);
  }
  throw new Error('Timed out waiting for ' + what);
}

function health(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: api + '/health', agent: false,
      signal: AbortSignal.timeout(1000) }, res => {
      res.resume();
      resolve(res.statusCode === 200 ? res.headers['x-slot'] || 'ready' : null);
    });
    req.on('error', () => resolve(null));
  });
}

function start(port) {
  return run(process.execPath, [path.resolve('streaming/index.js')], {
    NODE_ENV: 'test', PORT: String(port), BIND: '127.0.0.1',
    DB_NAME: 'stream_roll_test', DB_HOST: '127.0.0.1', DB_PORT: '18404', DB_USER: 'test',
    REDIS_HOST: '127.0.0.1', REDIS_PORT: String(redisPort),
    STREAMING_CLUSTER_NUM: '1', LOG_LEVEL: 'error',
  });
}

const config = path.join(dir, 'nginx.conf');
const args = ['-e', 'stderr', '-p', dir + '/', '-c', config];
function render(port) {
  return `daemon off;
worker_processes 2;
pid ${dir}/nginx.pid;
error_log ${dir}/errors.log warn;
events { worker_connections 4096; }
http {
  client_body_temp_path ${dir}/body;
  proxy_temp_path ${dir}/proxy;
  fastcgi_temp_path ${dir}/fastcgi;
  uwsgi_temp_path ${dir}/uwsgi;
  scgi_temp_path ${dir}/scgi;
  log_format counts '$status $uri $upstream_addr';
  access_log ${dir}/counts.log counts;
  map $http_upgrade $connection_upgrade { default upgrade; '' close; }
  upstream streaming { server 127.0.0.1:${port}; }
  server {
    listen 127.0.0.1:${front};
    location /api/v1/streaming {
      proxy_pass http://streaming;
      proxy_buffering off;
      proxy_http_version 1.1;
      proxy_set_header Upgrade $http_upgrade;
      proxy_set_header Connection $connection_upgrade;
      add_header X-Slot ${port} always;
    }
  }
}`;
}

function check() {
  execFileSync('nginx', [...args, '-t', '-q'], { cwd: dir });
}

async function route(target) {
  assert.equal(await health(target), 'ready', 'candidate unavailable');
  const old = fs.readFileSync(config);
  const replace = data => {
    fs.writeFileSync(config + '.next', data);
    fs.renameSync(config + '.next', config);
  };
  const reload = () => execFileSync('nginx', [...args, '-s', 'reload']);
  try {
    replace(render(target));
    check();
    reload();
    await until(async () => {
      const slot = await health(front);
      assert.ok(slot, 'proxy health failed during switch');
      probes++;
      return slot === String(target);
    }, 'new workers');
  } catch (err) {
    replace(old);
    check();
    reload();
    throw err;
  }
}

function connect(type, slot) {
  return new Promise((resolve, reject) => {
    const stream = { data: '', expected: [], type, slot };
    const closed = () => { stream.closed = true; if (!closing && !stream.retiring) lost++; };
    const ready = res => {
      if (res.headers['x-slot'] !== String(slot)) {
        reject(new Error('unexpected backend'));
        return;
      }
      connections.push(stream);
      resolve();
    };
    if (type === 'ws') {
      const ws = new WebSocket('ws://127.0.0.1:' + front + api, { handshakeTimeout: 4000 });
      let response;
      stream.close = () => ws.terminate();
      ws.on('upgrade', res => { response = res; });
      ws.on('message', data => { stream.data += data.toString(); });
      ws.on('close', closed);
      ws.on('error', reject);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'subscribe', stream: 'hashtag', tag: 'rolltest' }));
        ready(response);
      });
    } else {
      const req = http.get('http://127.0.0.1:' + front + api + '/hashtag?tag=rolltest', { agent: false }, res => {
        if (res.statusCode !== 200) return reject(new Error('SSE ' + res.statusCode));
        stream.close = () => res.destroy();
        res.on('close', closed);
        res.on('data', part => { stream.data += part.toString(); });
        ready(res);
      });
      req.on('error', reject);
    }
  });
}

async function add(slot, n) {
  for (let i = 0; i < n; i += 10) {
    await Promise.all(Array.from({ length: 10 }, (_, j) => connect(j ? 'ws' : 'sse', slot)));
  }
  await delay(400);
}

function verifyDelivery(stream) {
  for (const marker of stream.expected) {
    assert.equal(stream.data.split(marker).length, 2, 'duplicate or missing ' + marker);
  }
}

async function publish(marker) {
  for (const c of connections) c.expected.push(marker);
  const listeners = Number(execFileSync('redis-cli', ['-p', String(redisPort), 'publish',
    'timeline:hashtag:rolltest', JSON.stringify({ event: 'delete', payload: marker })]));
  assert.ok(listeners > 0);
  await until(() => connections.every(c => c.data.includes(marker)), marker);
  await delay(100);
  assert.equal(lost, 0);
  connections.forEach(verifyDelivery);
  console.log(marker, connections.length, 'listeners', listeners, 'lost', lost);
}

function established(port) {
  const suffix = ':' + port.toString(16).toUpperCase().padStart(4, '0');
  return ['tcp', 'tcp6'].flatMap(file => {
    const name = '/proc/net/' + file;
    if (!fs.existsSync(name)) return [];
    return fs.readFileSync(name, 'utf8').trim().split('\n').slice(1);
  }).filter(line => {
    const fields = line.trim().split(/\s+/);
    return fields[1].endsWith(suffix) && fields[3] === '01';
  }).length;
}

async function main() {
  for (const port of [front, blue, green, redisPort, 18404]) {
    const server = require('node:net').createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => server.close(resolve));
    });
  }
  run('redis-server', ['--port', String(redisPort), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no']);
  start(blue);
  await until(() => health(blue), 'blue');
  fs.writeFileSync(config, render(blue));
  check();
  run('nginx', args);
  await until(async () => (await health(front)) === String(blue), 'front');
  await add(blue, 350);
  await publish('marker-a');
  await assert.rejects(route(green), /candidate unavailable/);
  assert.equal(await health(front), String(blue));
  const candidate = start(green);
  await until(() => health(green), 'green');
  await route(green);
  await add(green, 40);
  await publish('marker-b');
  await route(blue);
  await add(blue, 10);
  await publish('marker-c');
  // Rollback must not disconnect clients still on green. Simulate those
  // clients leaving voluntarily before retiring the candidate.
  const draining = connections.filter(c => c.slot === green);
  assert.equal(draining.length, 40);
  assert.ok(established(green) >= draining.length);
  for (const c of draining) {
    c.retiring = true;
    c.close();
  }
  await until(() => draining.every(c => c.closed) && established(green) === 0, 'drain');
  draining.forEach(verifyDelivery);
  for (const c of draining) connections.splice(connections.indexOf(c), 1);
  candidate.kill('SIGTERM');
  await until(() => candidate.exitCode !== null || candidate.signalCode !== null, 'candidate exit');
  assert.equal(await health(green), null);
  await publish('marker-d');
  closing = true;
  connections.forEach(c => c.close());
  await until(() => connections.every(c => c.closed) && established(blue) === 0, 'client close');
  connections.forEach(verifyDelivery);
  await delay(300);
  const lines = fs.readFileSync(path.join(dir, 'counts.log'), 'utf8').trim().split('\n');
  assert.ok(!lines.some(s => /^5/.test(s)), 'proxy 5xx');
  assert.equal(lines.filter(s => s.startsWith('101 ')).length, 360);
  assert.equal(lines.filter(s => s.startsWith('200 ' + api + '/hashtag ')).length, 40);
  assert.equal(lost, 0);
  console.log('PASS', probes, 'switch checks, 360 WebSockets, 40 SSE, no proxy 5xx');
}

const watchdog = setTimeout(() => { console.error('timeout'); process.exit(1); }, 60000);
process.on('exit', () => {
  for (const child of workers.reverse()) {
    if (child.pid && child.exitCode === null && child.signalCode === null) { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }
  }
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));
main().then(() => {
  clearTimeout(watchdog);
  process.exit(0);
}).catch(e => { console.error(e); process.exit(1); });
