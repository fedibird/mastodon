// Vite does not run the Webpack plugin that replaces offline-plugin/runtime.
// Keep the existing same-origin worker, scope and push registration.
export async function install() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;

  const controlled = navigator.serviceWorker.controller;
  try {
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    if (controlled) return;

    // Include the initial module graph which loaded before clients.claim().
    const { active } = await navigator.serviceWorker.ready;
    if (document.readyState !== 'complete') {
      await new Promise(resolve => window.addEventListener('load', resolve, { once: true }));
    }
    const urls = new Set(performance.getEntriesByType('resource').map(entry => entry.name));
    for (const node of document.querySelectorAll('script[type="module"][src], link[rel="stylesheet"], link[rel="modulepreload"]')) {
      urls.add(node.src || node.href);
    }
    active.postMessage({
      type: 'fedibird:vite-assets',
      urls: [...urls].filter(url => url.startsWith(location.origin + '/vite/assets/') && !/[?#]/.test(url)),
    });
  } catch (error) {
    console.error('Service worker setup failed', error);
  }
}
