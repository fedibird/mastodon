// Only a server-rendered, verified entrance supplies this head tag. Capture
// the decision once, before any user content can be mounted in the document.
const marker = typeof document !== 'undefined' && document.head?.querySelector('meta[name="web-ui-canonical-origin"]');
export const strictWebUI = !!marker;
const canonicalOrigin = marker && new URL(marker.content).origin;

const httpUrl = input => {
  if (typeof input !== 'string' || !input.trim()) return null;

  try {
    const url = new URL(input, document.baseURI);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
};

// Pass the checked absolute URL to the transport, even for relative inputs.
export const requestUrl = input => {
  if (!strictWebUI) return input;

  const url = httpUrl(input);
  if (!url || url.origin !== window.location.origin) throw new TypeError('Invalid WebUI request origin');

  return url.href;
};

export const webUIFetch = (input, options, transport = fetch) => {
  if (!strictWebUI) return transport(input, options);

  try {
    return transport(requestUrl(input), { ...options, redirect: 'error' });
  } catch (error) {
    return Promise.reject(error);
  }
};

export const streamingBase = input => {
  if (!strictWebUI) return input;

  const page = window.location;
  const protocol = page.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = new URL(input);
  if (url.protocol !== protocol || url.host !== page.host || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new TypeError('Invalid WebUI streaming origin');
  }

  return url.origin;
};

// Project browser links only. Do not change REST fields, stored HTML or
// values used by actions that deliberately copy/share canonical URLs.
export const browserHref = input => {
  if (!strictWebUI) return input;

  const url = httpUrl(input);
  if (!url || url.origin !== canonicalOrigin) return input;

  return window.location.origin + url.pathname + url.search + url.hash;
};

// StatusContent compares links against canonical tags and mentions each time
// React reuses a node. Restore only attributes that we projected ourselves.
const originalLinks = new WeakMap();

export const restoreLinks = root => {
  if (!strictWebUI) return;

  root.querySelectorAll('a[href]').forEach(link => {
    const saved = originalLinks.get(link);
    if (saved && saved.projected === link.getAttribute('href')) link.setAttribute('href', saved.original);
    originalLinks.delete(link);
  });
};

export const projectLinks = root => {
  if (!strictWebUI) return;

  root.querySelectorAll('a[href]').forEach(link => {
    const original = link.getAttribute('href');
    const projected = browserHref(original);
    if (projected !== original) {
      originalLinks.set(link, { original, projected });
      link.setAttribute('href', projected);
    }
  });
};

export const quoteTarget = input => {
  const url = httpUrl(browserHref(input));
  if (!url) return null;

  return { href: url.href, internal: url.origin === window.location.origin };
};
