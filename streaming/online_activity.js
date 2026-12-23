// @ts-check
const { createHmac } = require('node:crypto');

// One short-lived connection per nonempty batch. No shared Redis client,
// offline queue, retries or dependency on a healthy metrics server.
function writeBatch(path, minute, values) {
  const redis = require('redis');
  const client = redis.createClient(path, {
    enable_offline_queue: false,
    retry_strategy: () => undefined,
  });
  let closed = false;
  const timer = setTimeout(close, 500);
  function close() {
    // end(true) can re-enter through exec's callback. redis 3 uses
    // destroySoon(), which can otherwise wait forever for a stalled peer.
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    const socket = client.stream;
    try {
      client.end(true);
    } finally {
      socket.destroy();
    }
  }
  client.on('error', close);
  client.once('ready', () => {
    if (closed) return;
    try {
      const key = `online:v1:streaming:${minute}`;
      client.multi().pfadd(key, ...values).expireat(key, (minute + 65) * 60).exec(close);
    } catch {
      close();
    }
  });
}

function createOnlineActivity(env, write = writeBatch) {
  const path = env.ONLINE_ACTIVITY_SOCKET;
  const secret = env.ONLINE_ACTIVITY_SECRET;
  if (!path?.startsWith('/') || !/^[0-9a-f]{64}$/.test(secret)) return () => {};

  let pending = new Map();
  let size = 0;
  let scheduled = false;

  function flush() {
    const batch = pending;
    pending = new Map();
    size = 0;
    scheduled = false;
    for (const [minute, values] of batch) {
      try {
        write(path, minute, values);
      } catch {
        // Drop failed batches without logging identifiers or retrying.
      }
    }
  }

  return (accountId) => {
    if (!accountId || size >= 4096) return;
    try {
      const minute = Math.floor(Date.now() / 60000);
      const digest = createHmac('sha256', secret).update(`streaming:${accountId}`).digest('hex');
      if (!pending.has(minute)) pending.set(minute, new Set());
      const values = pending.get(minute);
      if (!values.has(digest)) {
        values.add(digest);
        size++;
      }
      if (!scheduled) {
        setTimeout(flush, 5000).unref();
        scheduled = true;
      }
    } catch {
      // Metrics must never break a connection.
    }
  };
}

module.exports = { createOnlineActivity };
