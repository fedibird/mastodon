const { it } = require('node:test');
const assert = require('node:assert/strict');
const { configure, requestOrigin } = require('./web_ui_domains');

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
  `], { env: { ...process.env, WEB_UI_DOMAINS: host, WEB_UI_DOMAINS_ENABLED: 'false' } });
});

const settings = {
  WEB_UI_DOMAINS_ENABLED: 'true',
  WEB_UI_DOMAINS: host.toUpperCase() + ', two.web.example',
  LOCAL_DOMAIN: 'social.example',
  WEB_DOMAIN: 'web.example',
  ALTERNATE_DOMAINS: 'old.example',
  STREAMING_API_BASE_URL: 'wss://stream.example',
};

it('uses the server settings for both additional and legacy streaming routes', () => {
  const active = configure(settings);
  for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    assert.equal(requestOrigin(request({ host: host + ':443', origin: 'https://' + host }, peer), active), 'https://' + host);
  }
  for (const legacy of ['social.example', 'web.example', 'old.example', 'stream.example:443']) {
    assert.equal(requestOrigin(request({ host: legacy }), active), null);
  }
  for (const flag of [undefined, '', 'TRUE', '1', 'false']) {
    const off = configure({ ...settings, WEB_UI_DOMAINS_ENABLED: flag });
    assert.throws(() => requestOrigin(request(), off), { status: 401 });
    assert.equal(requestOrigin(request({ host: 'stream.example' }), off), null);
  }
  assert.throws(() => requestOrigin(request({ 'x-forwarded-ssl': 'off' }), active), { status: 401 });
  assert.throws(() => requestOrigin(request({}, '192.0.2.10'), active), { status: 401 });
});

it('accepts either spelling of the default HTTPS port only for default-port legacy hosts', () => {
  const active = configure({
    ...settings,
    WEB_DOMAIN: 'web.example:443',
    ALTERNATE_DOMAINS: 'old.example:8443',
    STREAMING_API_BASE_URL: '',
  });
  for (const legacy of ['web.example', 'web.example:443', 'old.example:8443']) {
    assert.equal(requestOrigin(request({ host: legacy }), active), null);
  }
  for (const other of ['web.example:8443', 'old.example', 'old.example:443']) {
    assert.throws(() => requestOrigin(request({ host: other }), active), { status: 401 });
  }
});

it('rejects malformed, duplicate, unrelated and overlapping hosts at startup', () => {
  for (const value of ['', ' , ', host + ',' + host, host + ':443', host + '/x', 'web.example', 'badweb.example', '*.web.example', '例.web.example', '127.0.0.1']) {
    assert.throws(() => configure({ ...settings, WEB_UI_DOMAINS: value }));
  }
  for (const override of [
    { WEB_DOMAIN: 'github.io', WEB_UI_DOMAINS: 'one.github.io' },
    { ALTERNATE_DOMAINS: host },
    { LOCAL_DOMAIN: host },
    { STREAMING_API_BASE_URL: 'wss://' + host + ':443' },
  ]) assert.throws(() => configure({ ...settings, ...override }));
});
