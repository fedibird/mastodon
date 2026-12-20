// Only transform parsed browser media fields. Never replace URL substrings in
// text, status permalinks, account identities or external article links.
const marker = typeof document !== 'undefined' && document.head?.querySelector('meta[name="web-ui-asset-origins"]');
const policy = marker && JSON.parse(marker.content);
const entrances = new Set(policy ? policy.entrances : []);
const dedicated = new Set(policy ? policy.dedicated : []);
const localAsset = /^\/(?:packs(?:-test)?|vite\/assets|system|emoji|media_proxy|avatars|headers|icons|assets|custom_emojis|images)\//;
const cacheParam = /^(?:\d+|(?:original_ext|v)=[a-zA-Z0-9._-]+)$/;
const mediaFields = new Set([
  'avatar', 'avatar_static', 'avatar_original', 'avatar_full', 'avatar_full_static', 'header_full', 'header_full_static', 'avatar_tiny', 'header', 'header_static', 'header_original',
  'preview_url', 'static_url', 'image_url', 'icon_url', 'thumbnail_url', 'poster', 'posterFallback', 'preview', 'mascot', 'src',
]);

export const browserAsset = (value, external = false) => {
  if (!policy || !value || typeof value !== 'string') return value;

  try {
    const url = new URL(value, document.baseURI);
    if (url.username || url.password) return null;
    if (url.origin === window.location.origin && ['http:', 'https:'].includes(url.protocol)) return value;
    if (url.protocol !== 'https:') return null;

    if (!entrances.has(url.hostname.replace(/\.$/, ''))) {
      return external || dedicated.has(url.origin) ? value : null;
    }

    // Moving a signature to a different host would invalidate it. Unknown
    // query keys fail closed, including provider-specific signed URLs.
    if (url.port || !localAsset.test(url.pathname) || /%(?:2e|2f|5c)/i.test(url.pathname) || url.hash ||
        (url.search && !url.search.slice(1).split('&').every(pair => cacheParam.test(pair)))) return null;

    return window.location.origin + url.pathname + url.search;
  } catch {
    return null;
  }
};

function projectField(key, value) {
  if (!value || typeof value !== 'string') return value;
  if (mediaFields.has(key)) return browserAsset(value);
  if (key === 'image' && ('provider_name' in this || 'html' in this)) return browserAsset(value);
  if (key === 'url' && ('static_url' in this || 'preview_url' in this || 'shortcode' in this)) return browserAsset(value);

  return value;
}

export const fetchAsset = input => {
  if (!policy) return fetch(input);
  const src = browserAsset(input);
  if (!src) return Promise.reject(new TypeError('Invalid media URL'));
  return fetch(src, { redirect: 'error', credentials: 'same-origin' });
};

export const readWebUIData = response => policy ? response.text().then(parseWebUIData) : response.json();

export const parseWebUIData = input => policy ? JSON.parse(input, projectField) : JSON.parse(input);
