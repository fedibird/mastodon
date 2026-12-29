// @ts-check

import { streamingBase, strictWebUI } from 'mastodon/web_ui_origin';
import { checkWebUISession, sessionLocked, watchingWebUISession } from './web_ui_session';
import { openWebUISocket } from './web_ui_socket';
import WebSocketClient from '@gamestdio/websocket';

/**
 * @type {WebSocketClient | ReturnType<typeof openWebUISocket> | undefined}
 */
let sharedConnection;

// A pending retry in the legacy client survives close(). A watched viewer
// needs the same cancellable timer on either entrance.
const useManagedSocket = () => strictWebUI || watchingWebUISession();

/** @type {Set<() => void>} */
const eventSourceDisposers = new Set();

/**
 * @typedef Subscription
 * @property {string} channelName
 * @property {Object.<string, string>} params
 * @property {function(): void} onConnect
 * @property {function(StreamEvent): void} onReceive
 * @property {function(): void} onDisconnect
 * @property {function(): void} [onDispose]
 * @property {boolean} disposed
 * @property {boolean} attached
 */

/**
  * @typedef StreamEvent
  * @property {string} event
  * @property {unknown} payload
  */

/**
 * @type {Array.<Subscription>}
 */
const subscriptions = [];

/**
 * @type {Object.<string, number>}
 */
const subscriptionCounters = {};

/**
 * @param {Subscription} subscription
 */
const addSubscription = subscription => {
  subscriptions.push(subscription);
};

/**
 * @param {Subscription} subscription
 */
const removeSubscription = subscription => {
  const index = subscriptions.indexOf(subscription);

  if (index !== -1) {
    subscriptions.splice(index, 1);
  }
};

/**
 * @param {Subscription} subscription
 * @return {string}
 */
const subscriptionKey = subscription => channelNameWithInlineParams(subscription.channelName, subscription.params);

/**
 * @param {'subscribe' | 'unsubscribe'} type
 * @param {Subscription} subscription
 */
const sendSharedFrame = (type, subscription) => {
  if (!sharedConnection || sharedConnection.readyState !== WebSocketClient.OPEN) {
    return;
  }

  sharedConnection.send(JSON.stringify({
    type,
    stream: subscription.channelName,
    ...subscription.params,
  }));
};

// Attaching counts this subscription on the current socket. A transport drop
// clears that count because the server forgets channel subscriptions with the
// socket; an explicit dispose decrements only this subscription.
/**
 * @param {Subscription} subscription
 */
const attachSubscription = subscription => {
  if (subscription.disposed || subscription.attached) {
    return;
  }

  const key = subscriptionKey(subscription);
  const count = subscriptionCounters[key] || 0;

  if (count === 0) {
    sendSharedFrame('subscribe', subscription);
  }

  subscriptionCounters[key] = count + 1;
  subscription.attached = true;
  subscription.onConnect();
};

/**
 * @param {Subscription} subscription
 */
const detachSubscription = subscription => {
  if (!subscription.attached) {
    return;
  }

  const key = subscriptionKey(subscription);
  const count = subscriptionCounters[key] || 0;

  subscription.attached = false;

  if (count <= 1) {
    sendSharedFrame('unsubscribe', subscription);
    delete subscriptionCounters[key];
    return;
  }

  subscriptionCounters[key] = count - 1;
};

/**
 * @param {Subscription} subscription
 */
const releaseSubscription = subscription => {
  if (subscription.disposed) {
    return;
  }

  subscription.disposed = true;
  removeSubscription(subscription);
  detachSubscription(subscription);

  if (useManagedSocket() && subscriptions.length === 0) {
    sharedConnection?.close();
    sharedConnection = undefined;
  }

  if (typeof subscription.onDispose === 'function') {
    subscription.onDispose();
  }
};

const failSharedTransport = () => {
  /** @type {Record<string, boolean>} */
  const notified = {};
  const current = subscriptions.slice();

  current.forEach(subscription => {
    if (!subscription.attached) {
      return;
    }

    const key = subscriptionKey(subscription);

    if (!notified[key]) {
      notified[key] = true;
      sendSharedFrame('unsubscribe', subscription);
    }
  });

  Object.keys(subscriptionCounters).forEach(key => {
    delete subscriptionCounters[key];
  });

  current.forEach(subscription => {
    subscription.attached = false;

    if (!subscription.disposed) {
      subscription.onDisconnect();
    }
  });
};

// Group feeds are separate channels for the same id when tagged differs.
/**
 * @param {string} channelName
 * @param {Record<string, string>} params
 * @param {readonly string[]} stream
 */
export const subscriptionMatchesStream = (channelName, params, stream) => {
  const streamChannelName = stream[0];

  if (stream.length === 1) {
    return channelName === streamChannelName;
  }

  const streamIdentifier = stream[1];

  if (channelName.startsWith('hashtag')) {
    return channelName === streamChannelName && params.tag === streamIdentifier;
  } else if (channelName.startsWith('list')) {
    return channelName === streamChannelName && params.list === streamIdentifier;
  } else if (channelName.startsWith('public:domain')) {
    return channelName === streamChannelName && params.domain === streamIdentifier;
  } else if (channelName.startsWith('group')) {
    if (channelName !== streamChannelName || params.id !== streamIdentifier) {
      return false;
    }

    const messageTag = stream.length > 2 && stream[2] ? String(stream[2]).toLowerCase() : '';
    const subscriptionTag = params.tagged ? String(params.tagged).toLowerCase() : '';

    return messageTag === subscriptionTag;
  }

  return false;
};

const sharedCallbacks = {
  connected () {
    if (sessionLocked()) {
      sharedConnection?.close();
      return;
    }
    subscriptions.slice().forEach(subscription => attachSubscription(subscription));
  },

  /** @param {StreamEvent & { stream: string[] }} data */
  received (data) {
    const { stream } = data;
    const deliveries = subscriptions.filter(subscription => (
      !subscription.disposed && subscriptionMatchesStream(subscription.channelName, subscription.params, stream)
    ));

    deliveries.forEach(subscription => {
      if (!subscription.disposed) {
        subscription.onReceive(data);
      }
    });
  },

  disconnected () {
    if (sessionLocked()) return;
    checkWebUISession();
    failSharedTransport();
  },

  reconnected () {
  },
};

export const stopWebUIStream = () => {
  sharedConnection?.close();
  sharedConnection = undefined;
  subscriptions.slice().forEach(releaseSubscription);
  eventSourceDisposers.forEach(dispose => dispose());
};

/**
 * @param {string} channelName
 * @param {Object.<string, string>} params
 * @return {string}
 */
const channelNameWithInlineParams = (channelName, params) => {
  if (Object.keys(params).length === 0) {
    return channelName;
  }

  return `${channelName}&${Object.keys(params).map(key => `${key}=${params[key]}`).join('&')}`;
};

/**
 * @param {string} channelName
 * @param {Object.<string, string>} params
 * @param {(dispatch: Function, getState: Function) => Pick<Subscription, 'onConnect' | 'onReceive' | 'onDisconnect' | 'onDispose'>} callbacks
 * @return {(dispatch: Function, getState: () => { getIn(path: ['meta', 'streaming_api_base_url' | 'access_token']): string }) => () => void}
 */
export const connectStream = (channelName, params, callbacks) => (dispatch, getState) => {
  if (sessionLocked()) return () => {};
  const streamingAPIBaseURL = streamingBase(getState().getIn(['meta', 'streaming_api_base_url']));
  const accessToken = getState().getIn(['meta', 'access_token']);
  const { onConnect, onReceive, onDisconnect, onDispose } = callbacks(dispatch, getState);

  // If we cannot use a websockets connection, we must fall back
  // to using individual connections for each channel
  if (!streamingAPIBaseURL.startsWith('ws')) {
    let disposed = false;
    /**
     * @template {unknown[]} Args
     * @param {(...args: Args) => void} fn
     * @param {Args} args
     */
    const accept = (fn, ...args) => {
      if (!disposed && !sessionLocked() && typeof fn === 'function') {
        fn(...args);
      }
    };
    const connection = createConnection(streamingAPIBaseURL, accessToken, channelNameWithInlineParams(channelName, params), {
      connected () {
        accept(onConnect);
      },

      received (data) {
        accept(onReceive, data);
      },

      disconnected () {
        if (disposed || sessionLocked()) return;
        checkWebUISession();
        accept(onDisconnect);
      },

      reconnected () {
        accept(onConnect);
      },
    });

    const dispose = () => {
      if (disposed) {
        return;
      }

      disposed = true;
      eventSourceDisposers.delete(dispose);

      try {
        if (typeof onDispose === 'function') {
          onDispose();
        }
      } finally {
        connection.close();
      }
    };
    eventSourceDisposers.add(dispose);
    return dispose;
  }

  const subscription = {
    channelName,
    params,
    onConnect,
    onReceive,
    onDisconnect,
    onDispose,
    disposed: false,
    attached: false,
  };

  addSubscription(subscription);

  // If a connection is open, we can execute the subscription right now. Otherwise,
  // because we have already registered it, it will be executed on connect

  if (!sharedConnection) {
    const isCurrent = () => !sessionLocked() && getState().getIn(['meta', 'access_token']) === accessToken;
    sharedConnection = useManagedSocket()
      ? openWebUISocket(streamingAPIBaseURL, accessToken, isCurrent, sharedCallbacks)
      : /** @type {WebSocketClient} */ (createConnection(streamingAPIBaseURL, accessToken, '', sharedCallbacks));
  } else if (sharedConnection.readyState === WebSocketClient.OPEN) {
    attachSubscription(subscription);
  }

  return () => {
    releaseSubscription(subscription);
  };
};

// EventSource only emits listeners registered here. WebSocket frames are
// parsed as a whole message and are not filtered by this list.
export const KNOWN_EVENT_TYPES = [
  'update',
  'status.update',
  'delete',
  'expire',
  'notification',
  'conversation',
  'filters_changed',
  'encrypted_message',
  'announcement',
  'announcement.delete',
  'announcement.reaction',
  'preferences_changed',
  'emoji_mutes_changed',
  'emoji_mute_preference',
];

/**
 * @param {MessageEvent} e
 * @param {function(StreamEvent): void} received
 */
const handleEventSourceMessage = (e, received) => {
  received({
    event: e.type,
    payload: e.data,
  });
};

/**
 * @param {string} streamingAPIBaseURL
 * @param {string} accessToken
 * @param {string} channelName
 * @param {{ connected(): void, received(data: StreamEvent): void, disconnected(): void, reconnected(): void }} callbacks
 * @return {WebSocketClient | EventSource}
 */
const createConnection = (streamingAPIBaseURL, accessToken, channelName, { connected, received, disconnected, reconnected }) => {
  const params = channelName.split('&');

  channelName = /** @type {string} */ (params.shift());

  if (streamingAPIBaseURL.startsWith('ws')) {
    // The client accepts a single protocol string as well as an array.
    // Its bundled declaration only lists the array form.
    /** @typedef {new (url: string, protocols: string | string[]) => WebSocketClient} ClientConstructor */
    const ws = new (/** @type {ClientConstructor} */ (WebSocketClient))(`${streamingAPIBaseURL}/api/v1/streaming/?${params.join('&')}`, accessToken);

    ws.onopen      = connected;
    ws.onmessage   = e => received(JSON.parse(e.data));
    ws.onclose     = disconnected;
    ws.onreconnect = reconnected;

    return ws;
  }

  channelName = channelName.replace(/:/g, '/');

  if (channelName.endsWith(':media')) {
    channelName = channelName.replace('/media', '');
    params.push('only_media=true');
  }

  params.push(`access_token=${accessToken}`);

  const es = new EventSource(`${streamingAPIBaseURL}/api/v1/streaming/${channelName}?${params.join('&')}`);

  es.onopen = () => {
    connected();
  };

  KNOWN_EVENT_TYPES.forEach(type => {
    es.addEventListener(type, e => handleEventSourceMessage(/** @type {MessageEvent} */ (e), received));
  });

  es.onerror = /** @type {function(): void} */ (disconnected);

  return es;
};
