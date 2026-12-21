import { assetProjector } from './asset_projector';

// Only transform parsed browser media fields. Never replace URL substrings in
// text, status permalinks, account identities or external article links.
const marker = typeof document !== 'undefined' && document.head?.querySelector('meta[name="web-ui-asset-origins"]');
const policy = marker && JSON.parse(marker.content);
const project = policy && assetProjector(policy);
const mediaFields = new Set([
  'avatar', 'avatar_static', 'avatar_original', 'avatar_full', 'avatar_full_static', 'header_full', 'header_full_static', 'avatar_tiny', 'header', 'header_static', 'header_original',
  'preview_url', 'static_url', 'image_url', 'icon_url', 'thumbnail_url', 'poster', 'posterFallback', 'preview', 'mascot', 'src',
]);

export const browserAsset = (value, external = false) =>
  project ? project(value, window.location.origin, document.baseURI, external) : value;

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
