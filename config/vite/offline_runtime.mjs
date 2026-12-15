// Vite does not run the Webpack plugin that replaces offline-plugin/runtime.
// Keep the existing same-origin worker, scope and push registration for now.
export function install() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;

  return navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(error => {
    console.error('Service worker registration failed', error);
  });
}
