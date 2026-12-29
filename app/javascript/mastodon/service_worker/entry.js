// import { freeStorage, storageFreeable } from '../storage/modifier';
import { strictEntrance } from './web_push_notifications';

// function openSystemCache() {
//   return caches.open('mastodon-system');
// }

function openWebCache() {
  return caches.open('mastodon-web');
}

function fetchRoot() {
  return fetch('/', { credentials: 'include', redirect: 'manual' });
}

// const firefox = navigator.userAgent.match(/Firefox\/(\d+)/);
// const invalidOnlyIfCached = firefox && firefox[1] < 60;

self.addEventListener('install', function(event) {
  // Never persist authenticated entrance documents in Cache Storage.
  if (strictEntrance) return;
  if (self.fedibirdViteAssets) {
    // Only a fresh registration needs to prepare the initial home.
    // An update must leave the active worker's document untouched.
    if (!self.registration.active) event.waitUntil(self.fedibirdViteAssets.firstInstall(openWebCache()));
    return;
  }

  event.waitUntil(Promise.all([openWebCache(), fetchRoot()]).then(([cache, root]) => cache.put('/', root)));
});
self.addEventListener('activate', function(event) {
  event.waitUntil(self.clients.claim());
});
self.addEventListener('fetch', function(event) {
  const url = new URL(event.request.url);

  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith('/web/')) {
    if (strictEntrance) return;
    const asyncResponse = fetchRoot();
    const asyncCache = openWebCache();

    if (self.fedibirdViteAssets) {
      self.fedibirdViteAssets.navigate(event, asyncResponse, asyncCache);
      return;
    }

    event.respondWith(asyncResponse.then(
      response => {
        const clonedResponse = response.clone();
        asyncCache.then(cache => cache.put('/', clonedResponse)).catch();
        return response;
      },
      () => asyncCache.then(cache => cache.match('/'))));
  } else if (url.pathname === '/auth/sign_out') {
    const asyncResponse = fetch(event.request);
    const asyncCache = openWebCache();

    event.respondWith(asyncResponse.then(response => {
      if (response.ok || response.type === 'opaqueredirect') {
        return Promise.all([
          self.fedibirdViteAssets ? self.fedibirdViteAssets.signOut(asyncCache) : asyncCache.then(cache => cache.delete('/')),
          indexedDB.deleteDatabase('mastodon'),
          strictEntrance && self.registration.getNotifications().then(items => items.forEach(item => item.close())).catch(() => {}),
        ]).then(() => response);
      }

      return response;
    }));
  } /* else if (storageFreeable && (ATTACHMENT_HOST ? url.host === ATTACHMENT_HOST : url.pathname.startsWith('/system/'))) {
    event.respondWith(openSystemCache().then(cache => {
      return cache.match(event.request.url).then(cached => {
        if (cached === undefined) {
          const asyncResponse = invalidOnlyIfCached && event.request.cache === 'only-if-cached' ?
            fetch(event.request, { cache: 'no-cache' }) : fetch(event.request);

          return asyncResponse.then(response => {
            if (response.ok) {
              cache
                .put(event.request.url, response.clone())
                .catch(()=>{}).then(freeStorage()).catch();
            }

            return response;
          });
        }

        return cached;
      });
    }));
  } */
});
