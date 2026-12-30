export const assetProjector = policy => {
  const entrances = new Set(policy ? policy.entrances : []);
  const dedicated = new Set(policy ? policy.dedicated : []);
  return (value, origin, baseURI, external = false) => project(value, origin, baseURI, external, entrances, dedicated);
};

const localAsset = /^\/(?:packs(?:-test)?|vite\/assets|system|emoji|media_proxy|avatars|headers|icons|assets|custom_emojis|images)\//;
const cacheParam = /^(?:\d+|(?:original_ext|v)=[a-zA-Z0-9._-]+)$/;
const project = (value, origin, baseURI, external, entrances, dedicated) => {
  if (!value || typeof value !== 'string') return value;

  try {
    const url = new URL(value, baseURI);
    if (url.username || url.password) return null;
    if (url.origin === origin && ['http:', 'https:'].includes(url.protocol)) return value;
    if (url.protocol !== 'https:') return null;

    if (!entrances.has(url.hostname.replace(/\.$/, ''))) {
      return external || dedicated.has(url.origin) ? value : null;
    }

    // Moving a signature to a different host would invalidate it. Unknown
    // query keys fail closed, including provider-specific signed URLs.
    if (url.port || !localAsset.test(url.pathname) || /%(?:2e|2f|5c)/i.test(url.pathname) || url.hash ||
        (url.search && !url.search.slice(1).split('&').every(pair => cacheParam.test(pair)))) return null;

    return origin + url.pathname + url.search;
  } catch {
    return null;
  }
};
