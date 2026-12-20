const canonical = 'https://web.example';
const dedicated = 'https://media.example';
const signed = dedicated + '/object?X-Amz-Signature=a%2FB%3D&k=1&k=2';

describe('WebUI asset routing', () => {
  let marker;

  beforeEach(() => {
    jest.resetModules();
    marker = document.createElement('meta');
    marker.name = 'web-ui-asset-origins';
    marker.content = JSON.stringify({ entrances: ['web.example', 'old.example', 'two.web.example'], dedicated: [dedicated] });
    document.head.appendChild(marker);
  });

  afterEach(() => marker.remove());

  it('separates media fields from canonical identity, text and external links', () => {
    const { parseWebUIData } = require('../web_ui_assets');
    const address = canonical + '/@alice/1';
    const avatar = 'https://old.example/system/avatar.png?123';
    const original = { url: address, content: avatar, account: { avatar, url: address }, media_attachments: [
      { url: signed, preview_url: canonical + '/media_proxy/123/small?original_ext=png' },
    ], emojis: [{ shortcode: 'test', url: avatar, static_url: signed }] };
    const data = parseWebUIData(JSON.stringify(original));
    expect(data.url).toBe(address);
    expect(data.content).toBe(avatar);
    expect(data.account.url).toBe(address);
    expect(data.account.avatar).toBe(window.location.origin + '/system/avatar.png?123');
    expect(data.emojis[0].url).toBe(data.account.avatar);
    expect(data.emojis[0].static_url).toBe(signed);
    expect(data.media_attachments[0].url).toBe(signed);
    expect(data.media_attachments[0].preview_url).toBe(window.location.origin + '/media_proxy/123/small?original_ext=png');
  });

  it('rejects unlisted hosts, non-portable paths and signed entrance URLs', () => {
    const { browserAsset } = require('../web_ui_assets');
    for (const url of ['https://evil.example/system/a', 'https://two.web.example/auth/sign_in', canonical + '/system/a?Signature=x',
      canonical + '/system/../auth', 'https://user@web.example/system/a', 'https://media.example.other/a', 'https://media.example:8080/a']) {
      expect(browserAsset(url)).toBeNull();
    }
    expect(browserAsset('https://external.example/a', true)).toBe('https://external.example/a');
    expect(browserAsset('https://two.web.example/auth/sign_in', true)).toBeNull();
  });

  it('projects player fields and refuses automatic redirects on downloads', async () => {
    const { readWebUIData, fetchAsset } = require('../web_ui_assets');
    const avatar = canonical + '/system/a';
    const player = await readWebUIData({ text: async () => JSON.stringify({ preview: avatar, posterFallback: avatar }) });
    expect(player).toEqual({ preview: window.location.origin + '/system/a', posterFallback: window.location.origin + '/system/a' });
    const originalFetch = global.fetch;
    try {
      global.fetch = jest.fn();
      await fetchAsset(signed);
      await expect(fetchAsset(canonical + '/auth/sign_in')).rejects.toThrow();
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(global.fetch).toHaveBeenCalledWith(signed, { redirect: 'error', credentials: 'same-origin' });
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('uses normal JSON parsing before launch', () => {
    marker.remove();
    const { parseWebUIData } = require('../web_ui_assets');
    const data = { avatar: canonical + '/system/a', header: 'https://other.example/a' };
    expect(parseWebUIData(JSON.stringify(data))).toEqual(data);
  });
});
