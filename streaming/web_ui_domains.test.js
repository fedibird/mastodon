const { it } = require('node:test');
const assert = require('node:assert/strict');
const { requestOrigin } = require('./web_ui_domains');

const host = 'one.web.example';
const config = {
  enabled: true,
  candidates: new Set([host, 'two.web.example']),
  legacy: new Set(['web.example', 'stream.example']),
  trustedPeers: new Set(['127.0.0.1']),
};
const request = (headers = {}, remoteAddress = '127.0.0.1') => ({
  socket: { remoteAddress },
  headers: { host, 'x-forwarded-proto': 'https', ...headers },
});

it('selects only a verified streaming entrance and keeps the gate closed', () => {
  assert.equal(requestOrigin(request(), config), 'https://' + host);
  assert.equal(requestOrigin(request({ host: 'stream.example' }), config), null);
  assert.throws(() => requestOrigin(request(), { ...config, enabled: false }), { status: 401 });
  assert.throws(() => requestOrigin(request({}, '192.0.2.1'), config), { status: 401 });
  for (const headers of [
    { host: 'unknown.example' }, { host: host + ':8443' }, { host: host + '.' },
    { 'x-forwarded-host': 'two.web.example' }, { 'x-forwarded-proto': 'http' },
    { 'x-forwarded-port': '80' }, { origin: 'https://two.web.example' }, { forwarded: 'proto=https' },
  ]) assert.throws(() => requestOrigin(request(headers), config), { status: 401 });
});

it('rejects configured candidates by default in a fresh process', () => {
  const { execFileSync } = require('node:child_process');
  execFileSync(process.execPath, ['-e', `
    const { requestOrigin } = require('./streaming/web_ui_domains');
    require('node:assert/strict').throws(() => requestOrigin({ headers: { host: 'ONE.web.example:443' } }), { status: 401 });
  `], { env: { ...process.env, WEB_UI_DOMAINS: host } });
});
