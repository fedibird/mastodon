jest.mock('@gamestdio/websocket', () => jest.fn());

const canonical = 'https://social.example';
const page = window.location.origin;
const ws = page.replace(/^http/, 'ws');

describe('verified WebUI entrance', () => {
  let marker;

  beforeEach(() => {
    jest.resetModules();
    marker = document.createElement('meta');
    marker.name = 'web-ui-canonical-origin';
    marker.content = canonical;
    document.head.appendChild(marker);
  });

  afterEach(() => {
    marker.remove();
  });

  it('validates the actual URL before invoking an Axios adapter with credentials', async () => {
    const { default: api, getLinks } = require('../api');
    const client = api(() => ({ getIn: () => 'session-token' }));
    const adapter = jest.fn(async config => ({ config, data: '{}' }));
    const next = '/api/v1/scheduled_statuses?max_id=1';
    const links = getLinks({ headers: { link: '<' + canonical + next + '>; rel="next", <' + page + next + '>; rel="prev"' } });
    expect(links.refs.map(link => link.rel)).toEqual(['prev']);
    expect(getLinks({ headers: { link: '<broken' } }).refs).toEqual([]);

    for (const url of [canonical + next, '//remote.example/path', 'https://[', page + ':99999', 'data:text/plain,x', page.replace('//', '//user@')]) {
      await expect(client.get(url, { adapter })).rejects.toThrow();
    }
    await expect(client.get(next, { baseURL: canonical, adapter })).rejects.toThrow();
    expect(adapter).not.toHaveBeenCalled();
    await client.get(next, { adapter });
    expect(adapter.mock.calls[0][0].url).toBe(page + next);
    expect(adapter.mock.calls[0][0].headers.Authorization).toBe('Bearer session-token');
  });

  it('rejects cross-origin fetch before dispatch, including a changed document base', async () => {
    const { webUIFetch } = require('../web_ui_origin');
    const transport = jest.fn();
    const base = document.createElement('base');
    base.href = canonical;
    document.head.appendChild(base);
    try {
      await expect(webUIFetch('/api/v1/list', {}, transport)).rejects.toThrow();
    } finally {
      base.remove();
    }
    expect(transport).not.toHaveBeenCalled();
    await webUIFetch('/api/v1/list', { redirect: 'follow' }, transport);
    expect(transport).toHaveBeenCalledWith(page + '/api/v1/list', { redirect: 'error' });
  });

  it('does not start a socket or EventSource for an invalid endpoint', () => {
    const { connectStream } = require('../stream');
    const { streamingBase } = require('../web_ui_origin');
    const socket = require('@gamestdio/websocket').default;
    const original = global.EventSource;
    global.EventSource = jest.fn();
    try {
      for (const base of ['wss://other.example', page, ws + '/path', ws.replace('//', '//user@'), ws.replace(/^wss?:/, ws.indexOf('wss:') === 0 ? 'ws:' : 'wss:')]) {
        expect(() => connectStream('user', {}, jest.fn())(jest.fn(), () => ({ getIn: () => base }))).toThrow('Invalid WebUI streaming origin');
      }
      expect(socket).not.toHaveBeenCalled();
      expect(global.EventSource).not.toHaveBeenCalled();
      expect(streamingBase(ws)).toBe(ws);
    } finally {
      global.EventSource = original;
    }
  });

  it('projects only browser links and preserves canonical data and external URLs', () => {
    const { browserHref, projectLinks, restoreLinks, quoteTarget } = require('../web_ui_origin');
    const path = '/@local/42?q=a%20b#post';
    const html = '<a href="' + canonical + path + '">Local</a>';
    const node = document.createElement('div');
    node.innerHTML = html;
    projectLinks(node);
    expect(node.firstChild.href).toBe(page + path);
    restoreLinks(node);
    expect(node.firstChild.href).toBe(canonical + path);
    projectLinks(node);
    expect(node.firstChild.href).toBe(page + path);
    expect(html).toContain(canonical);
    expect(quoteTarget(canonical + path)).toEqual({ href: page + path, internal: true });
    expect(quoteTarget('javascript:void(0)')).toBeNull();
    expect(browserHref(canonical + '//remote.example')).toBe(page + '//remote.example');
    expect(browserHref(canonical + '.other.example/a')).toBe(canonical + '.other.example/a');
    expect(browserHref(canonical + ':8443/a')).toBe(canonical + ':8443/a');
  });

  it('keeps legacy dedicated streaming, links and fetch options when the gate is closed', async () => {
    marker.remove();
    const { browserHref, streamingBase, webUIFetch } = require('../web_ui_origin');
    const transport = jest.fn();
    expect(streamingBase('wss://stream.example')).toBe('wss://stream.example');
    expect(browserHref(canonical + '/@a')).toBe(canonical + '/@a');
    await webUIFetch('/api/v1/list', {}, transport);
    expect(transport).toHaveBeenCalledWith('/api/v1/list', {});
  });
});
