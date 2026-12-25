// @ts-check

import { checkWebUISession } from './web_ui_session';

const MAX_DELAY = 30000;
const CONNECT_TIMEOUT = 15000;

/**
 * Own the single retry timer for a verified entrance. The legacy client's
 * internal backoff can't be cancelled or advanced on network recovery.
 * @param {string} base Validated by streamingBase before the first attempt.
 * @param {string} token
 * @param {() => boolean} isCurrent
 * @param {{connected(): void, disconnected(): void, received(data: any): void}} callbacks
 */
export function openWebUISocket(base, token, isCurrent, callbacks) {
  /** @type {WebSocket | undefined} */
  let socket;
  /** @type {number | undefined} */
  let retry;
  /** @type {number | undefined} */
  let deadline;
  let retryAt = 0;
  let delay = 1000;
  let stopped = false;
  let disconnected = false;
  let wakePending = false;
  let interrupted = false;

  function close() {
    stopped = true;
    window.clearTimeout(retry);
    window.clearTimeout(deadline);
    window.removeEventListener('offline', onOffline);
    window.removeEventListener('online', wake);
    window.removeEventListener('pageshow', onPageShow);
    document.removeEventListener('visibilitychange', onVisibility);
    const previous = socket;
    socket = undefined;
    previous?.close();
  }

  function onOffline() {
    interrupted = socket?.readyState === WebSocket.OPEN;
  }

  function notifyDisconnect() {
    if (disconnected) return;
    disconnected = true;
    callbacks.disconnected();
  }

  function wake() {
    if (stopped) return;
    if (interrupted && socket?.readyState === WebSocket.OPEN && navigator.onLine) {
      // A lost network can leave readyState OPEN long after the server
      // discarded the subscription. Invalidate it before close: neither
      // a missing close event nor a late frame may affect its successor.
      if (!active()) return;
      const previous = socket;
      socket = undefined;
      interrupted = false;
      previous.close();
      schedule(Math.random() * 500);
      notifyDisconnect();
      return;
    }
    if (socket) {
      // Don't race the handshake. Expedite the next attempt if this one fails.
      if (socket.readyState !== WebSocket.OPEN) wakePending = true;
      return;
    }
    if (retry === undefined) return;

    // Spread clients returning together, without postponing an earlier retry.
    if (retryAt - Date.now() <= 500) return;
    window.clearTimeout(retry);
    schedule(Math.random() * 500);
  }

  /** @param {number} wait */
  function schedule(wait) {
    retryAt = Date.now() + wait;
    retry = window.setTimeout(connect, wait);
  }

  /** @param {PageTransitionEvent} event */
  function onPageShow(event) {
    if (event.persisted) wake();
  }

  function onVisibility() {
    if (document.visibilityState === 'visible') wake();
  }

  function active() {
    if (isCurrent()) return true;
    close();
    return false;
  }

  function connect() {
    retry = undefined;
    if (stopped || socket || !active()) return;

    const ws = new WebSocket(base + '/api/v1/streaming/?', token);
    socket = ws;
    deadline = window.setTimeout(() => {
      if (socket === ws && ws.readyState === WebSocket.CONNECTING) ws.close();
    }, CONNECT_TIMEOUT);

    ws.onopen = () => {
      if (socket !== ws || !active()) return;
      window.clearTimeout(deadline);
      delay = 1000;
      wakePending = false;
      disconnected = false;
      callbacks.connected();
    };

    ws.onmessage = event => {
      if (socket !== ws || !active()) return;
      callbacks.received(JSON.parse(event.data));
    };

    ws.onerror = () => {
      if (socket === ws && isCurrent()) checkWebUISession();
    };

    ws.onclose = event => {
      if (socket !== ws) return;
      socket = undefined;
      interrupted = false;
      window.clearTimeout(deadline);
      if (!active()) return;

      // Preserve the previous terminal application close codes.
      if (event.code >= 3000) {
        close();
      } else {
        schedule(wakePending ? Math.random() * 500 : delay * (0.5 + Math.random() / 2));
        wakePending = false;
        delay = Math.min(MAX_DELAY, delay * 2);
      }

      // Start polling once per outage, including a failed initial handshake.
      notifyDisconnect();
    };
  }

  window.addEventListener('offline', onOffline);
  window.addEventListener('online', wake);
  window.addEventListener('pageshow', onPageShow);
  document.addEventListener('visibilitychange', onVisibility);
  connect();

  return {
    get readyState() {
      return socket?.readyState ?? WebSocket.CLOSED;
    },
    /** @param {string} data */
    send(data) {
      if (active()) socket?.send(data);
    },
    close,
  };
}
