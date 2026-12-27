// One viewer per document. Never transfer a token (or a logout command) to
// another tab: it may already belong to a different session.
let locked = false;
let check;

export const watchingWebUISession = () => Boolean(check);
export const sessionLocked = () => locked;
export const checkWebUISession = () => check?.();

export function watchWebUISession(readToken, lock) {
  if (check) return;

  const token = readToken();
  if (!token) return;

  let pending = false;
  let queued = false;
  let timer;
  let nextCheck = 0;

  check = async () => {
    if (locked || token !== readToken()) return;
    if (pending) {
      queued = true;
      return;
    }

    // Coalesce a burst of failures, including repeated socket handshakes.
    const wait = nextCheck - Date.now();
    if (wait > 0) {
      timer ??= setTimeout(() => {
        timer = undefined;
        check();
      }, wait);
      return;
    }

    pending = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    let expired = false;
    try {
      const response = await fetch(window.location.origin + '/api/v1/accounts/verify_credentials', {
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
        mode: 'same-origin',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        signal: controller.signal,
      });
      // Api::BaseController uses a fixed error. Doorkeeper localizes the
      // body, so require its Bearer challenge as well as a JSON error.
      if (response.status === 401) {
        const { error } = await response.json();
        const challenge = response.headers?.get('WWW-Authenticate') || '';
        expired = error === 'Invalid access token' || (
          typeof error === 'string' && error.length > 0 &&
          /^Bearer\s+realm="Doorkeeper",\s*error="invalid_token"(?:,|$)/.test(challenge)
        );
      }
    } catch {
      // Retry on the next signal. Never turn a transport error into logout.
    } finally {
      clearTimeout(timeout);
      pending = false;
    }

    if (token !== readToken()) return;
    if (expired) {
      locked = true;
      clearTimeout(timer);
      lock();
      return;
    }

    nextCheck = Date.now() + 10000;
    if (queued) {
      queued = false;
      check();
    }
  };

  // Background tabs can miss a disconnect while suspended.
  window.addEventListener('online', checkWebUISession);
  window.addEventListener('pageshow', event => {
    if (event.persisted) checkWebUISession();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkWebUISession();
  });
}
