// @ts-check

const os = require('os');
const throng = require('throng');
const dotenv = require('dotenv');
const express = require('express');
const http = require('http');
const redis = require('redis');
const pg = require('pg');
const log = require('npmlog');
const url = require('url');
const uuid = require('uuid');
const fs = require('fs');
const WebSocket = require('ws');
const { filteredResultsForStatus, buildCachedFilters, stripStreamingSearchableText } = require('./filtering');
const { createOnlineActivity } = require('./online_activity');

const env = process.env.NODE_ENV || 'development';
const alwaysRequireAuth = process.env.LIMITED_FEDERATION_MODE === 'true' || process.env.WHITELIST_MODE === 'true' || process.env.AUTHORIZED_FETCH === 'true';

dotenv.config({
  path: env === 'production' ? '.env.production' : '.env',
});

const { attachExternalFeed, detachExternalFeed, createCancellableQuery, PRIVATE_CONFIRM_MS } = require('./external_feed');
const { attachExternalBoost, detachExternalBoost } = require('./external_boost');

const { requestOrigin, bindingSQL } = require('./web_ui_domains');

log.level = process.env.LOG_LEVEL || 'verbose';

/**
 * @param {string} dbUrl
 * @return {Object.<string, any>}
 */
const dbUrlToConfig = (dbUrl) => {
  if (!dbUrl) {
    return {};
  }

  const params = url.parse(dbUrl, true);
  const config = {};

  if (params.auth) {
    [config.user, config.password] = params.auth.split(':');
  }

  if (params.hostname) {
    config.host = params.hostname;
  }

  if (params.port) {
    config.port = params.port;
  }

  if (params.pathname) {
    config.database = params.pathname.split('/')[1];
  }

  const ssl = params.query && params.query.ssl;

  if (ssl && ssl === 'true' || ssl === '1') {
    config.ssl = true;
  }

  return config;
};

/**
 * @param {Object.<string, any>} defaultConfig
 * @param {string} redisUrl
 */
const redisUrlToClient = (defaultConfig, redisUrl) => {
  const config = defaultConfig;

  if (!redisUrl) {
    return redis.createClient(config);
  }

  if (redisUrl.startsWith('unix://')) {
    return redis.createClient(redisUrl.slice(7), config);
  }

  return redis.createClient(Object.assign(config, {
    url: redisUrl,
  }));
};

const numWorkers = +process.env.STREAMING_CLUSTER_NUM || (env === 'development' ? 1 : Math.max(os.cpus().length - 1, 1));

/**
 * @param {string} json
 * @return {Object.<string, any>|null}
 */
const parseJSON = (json) => {
  try {
    return JSON.parse(json);
  } catch (err) {
    log.error(err);
    return null;
  }
};

const startMaster = () => {
  if (!process.env.SOCKET && process.env.PORT && isNaN(+process.env.PORT)) {
    log.warn('UNIX domain socket is now supported by using SOCKET. Please migrate from PORT hack.');
  }

  log.warn(`Starting streaming API server master with ${numWorkers} workers`);
};

const startWorker = (workerId) => {
  const recordStreaming = createOnlineActivity(process.env);
  log.warn(`Starting worker ${workerId}`);

  const pgConfigs = {
    development: {
      user:     process.env.DB_USER || pg.defaults.user,
      password: process.env.DB_PASS || pg.defaults.password,
      database: process.env.DB_NAME || 'mastodon_development',
      host:     process.env.DB_HOST || pg.defaults.host,
      port:     process.env.DB_PORT || pg.defaults.port,
      max:      10,
    },

    production: {
      user:     process.env.DB_USER || 'mastodon',
      password: process.env.DB_PASS || '',
      database: process.env.DB_NAME || 'mastodon_production',
      host:     process.env.DB_HOST || 'localhost',
      port:     process.env.DB_PORT || 5432,
      max:      10,
    },

    // NODE_ENV=test never falls back to the development or production database.
    test: {
      user:     process.env.DB_USER,
      password: process.env.DB_PASS,
      database: process.env.DB_NAME,
      host:     process.env.DB_HOST || 'localhost',
      port:     process.env.DB_PORT || 5432,
      max:      10,
    },
  };

  if (!!process.env.DB_SSLMODE && process.env.DB_SSLMODE !== 'disable') {
    pgConfigs.development.ssl = true;
    pgConfigs.production.ssl  = true;
    pgConfigs.test.ssl = true;
  }

  if (env === 'test') {
    const testDatabase = pgConfigs.test.database || '';

    if (!/^[A-Za-z0-9_]+$/.test(testDatabase) || !/test/i.test(testDatabase) || /development|production/i.test(testDatabase)) {
      throw new Error(`Refusing NODE_ENV=test database "${testDatabase}"`);
    }
  }

  const app = express();

  app.set('trusted proxy', process.env.TRUSTED_PROXY_IP || 'loopback,uniquelocal');

  const poolConfig = Object.assign({}, pgConfigs[env]);

  if (env !== 'test') {
    Object.assign(poolConfig, dbUrlToConfig(process.env.DATABASE_URL));
  }

  const pgPool = new pg.Pool(poolConfig);
  // Private confirms never wait on the ordinary pool. The connection timeout
  // belongs to this pool only, so account-timeline queries keep their own
  // settings. max stays the same size as the ordinary pool.
  const externalPool = new pg.Pool(Object.assign({}, poolConfig, {
    connectionTimeoutMillis: PRIVATE_CONFIRM_MS,
  }));
  const externalQuery = createCancellableQuery((done) => {
    externalPool.connect(done);
  });

  const detachExternalListener = listener => {
    detachExternalFeed(listener, { unsubscribe: unsubscribe });
    detachExternalBoost(listener, { unsubscribe: unsubscribe });
  };
  const server = http.createServer(app);
  const redisNamespace = process.env.REDIS_NAMESPACE || null;

  const redisParams = {
    host:     process.env.REDIS_HOST     || '127.0.0.1',
    port:     process.env.REDIS_PORT     || 6379,
    db:       process.env.REDIS_DB       || 0,
    password: process.env.REDIS_PASSWORD || undefined,
  };

  if (redisNamespace) {
    redisParams.namespace = redisNamespace;
  }

  const redisPrefix = redisNamespace ? `${redisNamespace}:` : '';

  const redisSubscribeClient = redisUrlToClient(redisParams, process.env.REDIS_URL);
  const redisClient = redisUrlToClient(redisParams, process.env.REDIS_URL);

  /**
   * @type {Object.<string, Array.<function(string): void>>}
   */
  const subs = {};

  let stats = {};

  redisSubscribeClient.on('message', (channel, message) => {
    const callbacks = subs[channel];

    log.silly(`New message on channel ${channel}`);

    if (!callbacks) {
      return;
    }

    callbacks.forEach(callback => callback(message));
  });

  /**
   * @param {string[]} channels
   * @return {function(): void}
   */
  const subscriptionHeartbeat = channels => {
    const interval = 6 * 60;

    const tellSubscribed = () => {
      channels.forEach(channel => redisClient.set(`${redisPrefix}subscribed:${channel}`, '1', 'EX', interval * 3));
    };

    tellSubscribed();

    const heartbeat = setInterval(tellSubscribed, interval * 1000);

    return () => {
      clearInterval(heartbeat);
    };
  };

  /**
   * @param {string} channel
   * @param {function(string): void} callback
   */
  const subscribe = (channel, callback) => {
    log.silly(`Adding listener for ${channel}`);
    subs[channel] = subs[channel] || [];

    if (subs[channel].length === 0) {
      log.verbose(`Subscribe ${channel}`);
      redisSubscribeClient.subscribe(channel);
    }

    subs[channel].push(callback);
  };

  /**
   * @param {string} channel
   * @param {function(string): void} callback
   */
  const unsubscribe = (channel, callback) => {
    log.silly(`Removing listener for ${channel}`);

    if (!subs[channel]) {
      return;
    }

    subs[channel] = subs[channel].filter(item => item !== callback);

    if (subs[channel].length === 0) {
      log.verbose(`Unsubscribe ${channel}`);
      redisSubscribeClient.unsubscribe(channel);
      delete subs[channel];
    }
  };

  const FALSE_VALUES = [
    false,
    0,
    '0',
    'f',
    'F',
    'false',
    'FALSE',
    'off',
    'OFF',
  ];

  /**
   * @param {any} value
   * @return {boolean}
   */
  const isTruthy = value =>
    value && !FALSE_VALUES.includes(value);

  /**
   * @param {any} req
   * @param {any} res
   * @param {function(Error=): void}
   */
  const allowCrossDomain = (req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'Authorization, Accept, Cache-Control');
    res.header('Access-Control-Allow-Methods', 'GET, OPTIONS');

    next();
  };

  /**
   * @param {any} req
   * @param {any} res
   * @param {function(Error=): void}
   */
  const setRequestId = (req, res, next) => {
    req.requestId = uuid.v4();
    res.header('X-Request-Id', req.requestId);

    next();
  };

  /**
   * @param {any} req
   * @param {any} res
   * @param {function(Error=): void}
   */
  const setRemoteAddress = (req, res, next) => {
    req.remoteAddress = req.connection.remoteAddress;

    next();
  };

  /**
   * @param {string} token
   * @param {any} req
   * @return {Promise.<void>}
   */
  const accountFromToken = (token, req) => new Promise((resolve, reject) => {
    pgPool.connect((err, client, done) => {
      if (err) {
        reject(err);
        return;
      }

      client.query('SELECT oauth_access_tokens.id, oauth_access_tokens.resource_owner_id, users.account_id, users.chosen_languages, oauth_access_tokens.scopes, devices.device_id, oauth_applications.name, oauth_applications.website, (select settings.value from settings where thing_type = \'User\' and thing_id=users.id and var = \'hide_bot_on_public_timeline\') as bot, (select exists (select settings.value from settings where thing_type = \'User\' and thing_id=users.id and var = \'enable_federated_timeline\' and value ilike \'%false%\')) as disable_federated_timeline FROM oauth_access_tokens LEFT JOIN oauth_applications ON oauth_access_tokens.application_id = oauth_applications.id INNER JOIN users ON oauth_access_tokens.resource_owner_id = users.id LEFT OUTER JOIN devices ON oauth_access_tokens.id = devices.access_token_id WHERE oauth_access_tokens.token = $1 AND oauth_access_tokens.revoked_at IS NULL AND ' + bindingSQL(2) + ' LIMIT 1', [token, req.webUiOrigin], (err, result) => {
        done();

        if (err) {
          reject(err);
          return;
        }

        if (result.rows.length === 0) {
          err = new Error('Invalid access token');
          err.status = 401;

          reject(err);
          return;
        }

        req.accessTokenId = result.rows[0].id;
        req.scopes = result.rows[0].scopes.split(' ');
        req.accountId = result.rows[0].account_id;
        req.userId = result.rows[0].resource_owner_id === null || result.rows[0].resource_owner_id === undefined ? null : String(result.rows[0].resource_owner_id);
        req.chosenLanguages = result.rows[0].chosen_languages;
        req.bot = result.rows[0].bot;
        req.enableFederatedTimeline = !result.rows[0].disable_federated_timeline;
        req.allowNotifications = req.scopes.some(scope => ['read', 'read:notifications'].includes(scope));
        req.deviceId = result.rows[0].device_id;
        req.applicationName = result.rows[0].name;
        req.website = result.rows[0].website;

        resolve();
      });
    });
  });

  /**
   * @param {any} req
   * @param {boolean=} required
   * @return {Promise.<void>}
   */
  const accountFromRequest = (req, required = true) => new Promise((resolve, reject) => {
    req.webUiOrigin = requestOrigin(req);
    const authorization = req.headers.authorization;
    const location      = url.parse(req.url, true);
    const accessToken   = location.query.access_token || req.headers['sec-websocket-protocol'];

    if (!authorization && !accessToken) {
      if (required) {
        const err = new Error('Missing access token');
        err.status = 401;

        reject(err);
        return;
      } else {
        resolve();
        return;
      }
    }

    const token = authorization ? authorization.replace(/^Bearer /, '') : accessToken;

    resolve(accountFromToken(token, req));
  });

  /**
   * @param {any} req
   * @return {string|undefined}
   */
  const channelNameFromPath = req => {
    const { path, query } = req;
    const onlyMedia = isTruthy(query.only_media);
    const withoutMedia = isTruthy(query.without_media);
    const names = [onlyMedia ? 'media' : null, withoutMedia ? 'nomedia' : null].filter(x => !!x);

    switch(path) {
    case '/api/v1/streaming/user':
      return 'user';
    case '/api/v1/streaming/user/notification':
      return 'user:notification';
    case '/api/v1/streaming/user/preferences':
      return 'user:preferences';
    case '/api/v1/streaming/public/index':
      return 'public:index';
    case '/api/v1/streaming/public':
      return ['public', ...names].join(':');
    case '/api/v1/streaming/public/local':
      return ['public:local', ...names].join(':');
    case '/api/v1/streaming/public/remote':
      return ['public:remote', ...names].join(':');
    case '/api/v1/streaming/public/domain':
      return ['public:domain', ...names].join(':');
    case '/api/v1/streaming/hashtag':
      return 'hashtag';
    case '/api/v1/streaming/hashtag/local':
      return 'hashtag:local';
    case '/api/v1/streaming/direct':
      return 'direct';
    case '/api/v1/streaming/list':
      return 'list';
    default:
      return undefined;
    }
  };

  const PUBLIC_CHANNELS = [
    'public',
    'group',
    'hashtag',
  ];

  /**
   * @param {string} message
   * @param {number} status
   * @return {Error}
   */
  const streamingError = (message, status) => {
    const err = new Error(message);

    err.status = status;

    return err;
  };

  /**
   * Mirrors User#functional? and Doorkeeper's accessible? for this stream only.
   * expires_in is a small TTL in seconds, not the preference revision.
   *
   * @param {any} row
   * @param {string} accountId
   * @return {boolean}
   */
  const preferencesAccountAllowed = (row, accountId) => {
    if (row.revoked_at) {
      return false;
    }

    if (row.expires_in !== null && row.expires_in !== undefined) {
      const expiresAt = new Date(row.created_at).getTime() + (Number(row.expires_in) * 1000);

      if (Date.now() > expiresAt) {
        return false;
      }
    }

    if (!row.confirmed_at || row.approved !== true || row.disabled === true) {
      return false;
    }

    if (row.suspended_at || row.memorial === true || row.moved_to_account_id) {
      return false;
    }

    return String(row.user_account_id) === String(accountId);
  };

  /**
   * @param {any} req
   * @return {Promise.<void>}
   */
  const authorizePreferencesAccount = (req) => new Promise((resolve, reject) => {
    if (!req.accessTokenId || !req.accountId) {
      reject(streamingError('Missing access token', 401));
      return;
    }

    pgPool.connect((err, client, done) => {
      if (err) {
        reject(err);
        return;
      }

      client.query('SELECT oauth_access_tokens.revoked_at, oauth_access_tokens.expires_in, oauth_access_tokens.created_at, users.confirmed_at, users.approved, users.disabled, users.account_id AS user_account_id, accounts.suspended_at, accounts.memorial, accounts.moved_to_account_id FROM oauth_access_tokens INNER JOIN users ON users.id = oauth_access_tokens.resource_owner_id INNER JOIN accounts ON accounts.id = users.account_id WHERE oauth_access_tokens.id = $1 AND users.account_id::text = $2 AND ' + bindingSQL(3) + ' LIMIT 1', [req.accessTokenId, String(req.accountId), req.webUiOrigin], (queryError, result) => {
        done();

        if (queryError) {
          reject(queryError);
          return;
        }

        if (result.rows.length === 0 || !preferencesAccountAllowed(result.rows[0], req.accountId)) {
          reject(streamingError('Invalid access token', 401));
          return;
        }

        resolve();
      });
    });
  });

  /**
   * @param {any} req
   * @return {Promise.<void>}
   */
  const authorizePreferencesStream = (req) => {
    if (!req.accountId || !Array.isArray(req.scopes)) {
      return Promise.reject(streamingError('Missing access token', 401));
    }

    if (!req.scopes.includes('read') && !req.scopes.includes('read:preferences')) {
      return Promise.reject(streamingError('Access token does not cover required scopes', 401));
    }

    return authorizePreferencesAccount(req);
  };

  /**
   * @param {any} req
   * @param {string} channelName
   * @return {Promise.<void>}
   */
  const checkScopes = (req, channelName) => new Promise((resolve, reject) => {
    log.silly(req.requestId, `Checking OAuth scopes for ${channelName}`);

    // When accessing public channels, no scopes are needed
    if (PUBLIC_CHANNELS.includes(channelName.split(':')[0])) {
      resolve();
      return;
    }

    // Preferences is not a normal user stream. read:statuses must not pass,
    // and the account check runs before any Redis subscription.
    if (channelName === 'user:preferences') {
      authorizePreferencesStream(req).then(resolve).catch(reject);
      return;
    }

    if (!Array.isArray(req.scopes)) {
      reject(streamingError('Missing access token', 401));
      return;
    }

    // The `read` scope has the highest priority, if the token has it
    // then it can access all streams
    const requiredScopes = ['read'];

    // When accessing specifically the notifications stream,
    // we need a read:notifications, while in all other cases,
    // we can allow access with read:statuses. Mind that the
    // user stream will not contain notifications unless
    // the token has either read or read:notifications scope
    // as well, this is handled separately.
    if (channelName === 'user:notification') {
      requiredScopes.push('read:notifications');
    } else {
      requiredScopes.push('read:statuses');
    }

    if (requiredScopes.some(requiredScope => req.scopes.includes(requiredScope))) {
      resolve();
      return;
    }

    const err = new Error('Access token does not cover required scopes');
    err.status = 401;

    reject(err);
  });

  /**
   * @param {any} info
   * @param {function(boolean, number, string): void} callback
   */
  const wsVerifyClient = (info, callback) => {
    // When verifying the websockets connection, we no longer pre-emptively
    // check OAuth scopes and drop the connection if they're missing. We only
    // drop the connection if access without token is not allowed by environment
    // variables. OAuth scope checks are moved to the point of subscription
    // to a specific stream.

    accountFromRequest(info.req, alwaysRequireAuth).then(() => {
      callback(true, undefined, undefined);
    }).catch(err => {
      log.error(info.req.requestId, err.toString());
      callback(false, 401, 'Unauthorized');
    });
  };

  /**
   * @typedef SystemMessageHandlers
   * @property {function(): void} onKill
   */

  /**
   * @param {any} req
   * @param {SystemMessageHandlers} eventHandlers
   * @return {function(string): void}
   */
  const createSystemMessageListener = (req, eventHandlers) => {
    return message => {
      const json = parseJSON(message);

      if (!json) return;

      const { event } = json;

      log.silly(req.requestId, `System message for ${req.accountId}: ${event}`);

      if (event === 'kill') {
        log.verbose(req.requestId, `Closing connection for ${req.accountId} due to expired access token`);
        eventHandlers.onKill();
      } else if (event === 'filters_changed') {
        log.verbose(req.requestId, `Invalidating filters cache for ${req.accountId}`);
        req.cachedFilters = null;
      }
    };
  };

  /**
   * @param {any} req
   * @param {any} res
   */
  const subscribeHttpToSystemChannel = (req, res) => {
    const accessTokenChannelId = `timeline:access_token:${req.accessTokenId}`;
    const systemChannelId = `timeline:system:${req.accountId}`;

    const listener = createSystemMessageListener(req, {

      onKill () {
        res.end();
      },

    });

    res.on('close', () => {
      unsubscribe(`${redisPrefix}${accessTokenChannelId}`, listener);
      unsubscribe(`${redisPrefix}${systemChannelId}`, listener);
    });

    subscribe(`${redisPrefix}${accessTokenChannelId}`, listener);
    subscribe(`${redisPrefix}${systemChannelId}`, listener);
  };

  /**
   * @param {any} req
   * @param {any} res
   * @param {function(Error=): void} next
   */
  const authenticationMiddleware = (req, res, next) => {
    if (req.method === 'OPTIONS') {
      next();
      return;
    }

    accountFromRequest(req, alwaysRequireAuth).then(async () => {
      const channelName = channelNameFromPath(req);

      if (!channelName) {
        httpNotFound(res);
        return;
      }

      await checkScopes(req, channelName);
      subscribeHttpToSystemChannel(req, res);
      next();
    }).catch(err => {
      next(err);
    });
  };

  /**
   * @param {Error} err
   * @param {any} req
   * @param {any} res
   * @param {function(Error=): void} next
   */
  const errorMiddleware = (err, req, res, next) => {
    log.error(req.requestId, err.toString());

    if (res.headersSent) {
      next(err);
      return;
    }

    res.writeHead(err.status || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.status ? err.toString() : 'An unexpected error occurred' }));
  };

  /**
   * @param {array}
   * @param {number=} shift
   * @return {string}
   */
  const placeholders = (arr, shift = 0) => arr.map((_, i) => `$${i + 1 + shift}`).join(', ');

  /**
   * @param {string} listId
   * @param {any} req
   * @return {Promise.<void>}
   */
  const authorizeListAccess = (listId, req) => new Promise((resolve, reject) => {
    const { accountId } = req;

    pgPool.connect((err, client, done) => {
      if (err) {
        reject('Not authorized to stream this list');
        return;
      }

      client.query('SELECT id, account_id FROM lists WHERE id = $1 LIMIT 1', [listId], (err, result) => {
        done();

        if (err || result.rows.length === 0 || result.rows[0].account_id !== accountId) {
          reject('Not authorized to stream this list');
          return;
        }

        resolve();
      });
    });
  });

  /**
   * One ticket per preferences subscription. Unsubscribe and disconnect clear it
   * so an in-flight re-authorization cannot deliver or close another stream.
   *
   * @typedef PreferencesTicket
   * @property {boolean} active
   */

  /** @type {WeakMap<function(string): void, PreferencesTicket>} */
  const preferencesTickets = new WeakMap();

  /**
   * @param {function(string): void} listener
   */
  const deactivatePreferencesTicket = listener => {
    const ticket = preferencesTickets.get(listener);

    if (ticket) {
      ticket.active = false;
    }
  };

  /**
   * @param {string[]} ids
   * @param {any} req
   * @param {function(string, string): void} output
   * @param {function(string[], function(string): void): void} attachCloseHandler
   * @param {boolean=} needsFiltering
   * @param {boolean=} notificationOnly
   * @param {boolean=} preferencesOnly
   * @param {{ kind: string, listId?: string }|null=} externalFeed
   * @return {function(string): void}
   */
  const streamFrom = (ids, req, output, attachCloseHandler, needsFiltering = false, notificationOnly = false, preferencesOnly = false, externalFeed = null) => {
    const accountId  = req.accountId || req.remoteAddress;
    const streamType = notificationOnly ? ' (notification)' : '';
    const preferencesTicket = preferencesOnly ? { active: true } : null;

    log.verbose(req.requestId, `Starting stream from ${ids.join(', ')} for ${accountId}${streamType}`);

    const listener = message => {
      const json = parseJSON(message);

      if (!json) return;

      const { event, payload, queued_at } = json;

      const transmit = () => {
        const now            = new Date().getTime();
        const delta          = now - queued_at;

        if (payload && typeof payload === 'object') {
          stripStreamingSearchableText(payload);
        }

        const encodedPayload = typeof payload === 'object' ? JSON.stringify(payload) : payload;

        log.silly(req.requestId, `Transmitting for ${accountId}: ${event} ${encodedPayload} Delay: ${delta}ms`);
        output(event, encodedPayload);
      };

      if (preferencesOnly) {
        if (event !== 'preferences_changed' || !preferencesTicket) {
          return;
        }

        const ticket = preferencesTicket;

        authorizePreferencesAccount(req).then(() => {
          if (!ticket.active) {
            return;
          }

          transmit();
        }).catch(() => {
          if (!ticket.active) {
            return;
          }

          log.verbose(req.requestId, `Closing preferences stream for ${req.accountId}`);

          if (req.closePreferencesStream) {
            req.closePreferencesStream();
          }
        });

        return;
      }

      if (notificationOnly && event !== 'notification') {
        return;
      }

      if (event === 'notification' && !req.allowNotifications) {
        return;
      }

      const fedibirdNotificationType = ['emoji_reaction', 'status_reference', 'scheduled_status', 'followed'];

      if (event === 'notification' && fedibirdNotificationType.includes(payload.type) && isStatuzer(req)) {
        return;
      }

      // Only messages that may require filtering are statuses, since notifications
      // are already personalized and deletes do not matter
      if (!needsFiltering || (event !== 'update' && event !== 'status.update')) {
        transmit();
        return;
      }

      const unpackedPayload  = payload;
      const targetAccountIds = [unpackedPayload.account.id].concat(unpackedPayload.mentions.map(item => item.id));
      const accountDomain    = unpackedPayload.account.acct.split('@')[1];

      if (Array.isArray(req.chosenLanguages) && unpackedPayload.language !== null && req.chosenLanguages.indexOf(unpackedPayload.language) === -1) {
        log.silly(req.requestId, `Message ${unpackedPayload.id} filtered by language (${unpackedPayload.language})`);
        return;
      }

      // When the account is not logged in, it is not necessary to confirm the block or mute
      if (!req.accountId) {
        transmit();
        return;
      }

      pgPool.connect((err, client, done) => {
        if (err) {
          log.error(err);
          return;
        }

        const queries = [
          client.query(`SELECT 1 FROM blocks WHERE (account_id = $1 AND target_account_id IN (${placeholders(targetAccountIds, 2)})) OR (account_id = $2 AND target_account_id = $1) UNION SELECT 1 FROM mutes WHERE account_id = $1 AND target_account_id IN (${placeholders(targetAccountIds, 2)})`, [req.accountId, unpackedPayload.account.id].concat(targetAccountIds)),
        ];

        if (accountDomain) {
          queries.push(client.query('SELECT 1 FROM account_domain_blocks WHERE account_id = $1 AND domain = $2', [req.accountId, accountDomain]));
        }

        if (!unpackedPayload.filtered && !req.cachedFilters) {
          queries.push(client.query('SELECT filter.id AS id, filter.phrase AS title, filter.context AS context, filter.expires_at AS expires_at, filter.action AS filter_action, keyword.keyword AS keyword, keyword.whole_word AS whole_word FROM custom_filters filter LEFT JOIN custom_filter_keywords keyword ON keyword.custom_filter_id = filter.id WHERE filter.account_id = $1 AND (filter.expires_at IS NULL OR filter.expires_at > NOW())', [req.accountId]));
          queries.push(client.query('SELECT filter.id AS id, filter.phrase AS title, filter.context AS context, filter.expires_at AS expires_at, filter.action AS filter_action, filtered_status.status_id AS status_id FROM custom_filter_statuses filtered_status JOIN custom_filters filter ON filtered_status.custom_filter_id = filter.id WHERE filter.account_id = $1 AND (filter.expires_at IS NULL OR filter.expires_at > NOW())', [req.accountId]));
          queries.push(client.query('SELECT filter.id AS id, filter.phrase AS title, filter.context AS context, filter.expires_at AS expires_at, filter.action AS filter_action, tag.name AS tag_name FROM custom_filter_tags tag JOIN custom_filters filter ON tag.custom_filter_id = filter.id WHERE filter.account_id = $1 AND (filter.expires_at IS NULL OR filter.expires_at > NOW())', [req.accountId]));
        }

        Promise.all(queries).then(values => {
          done();

          if (values[0].rows.length > 0 || (accountDomain && values[1].rows.length > 0)) {
            return;
          }

          if (!unpackedPayload.filtered && !req.cachedFilters) {
            const filterBase = accountDomain ? 2 : 1;
            const keywordRows = values[filterBase].rows;
            const statusRows = values[filterBase + 1].rows;
            const tagRows = values[filterBase + 2].rows;

            req.cachedFilters = buildCachedFilters(keywordRows, statusRows, tagRows);
          }

          // Check filters
          if (req.cachedFilters && !unpackedPayload.filtered) {
            payload.filtered = filteredResultsForStatus(unpackedPayload, req.cachedFilters);
          }

          transmit();
        }).catch(err => {
          log.error(err);
          done();
        });
      });
    };

    if (preferencesTicket) {
      preferencesTickets.set(listener, preferencesTicket);
      req.on('close', () => {
        preferencesTicket.active = false;
      });
    }

    ids.forEach(id => {
      subscribe(`${redisPrefix}${id}`, listener);
    });

    if (externalFeed) {
      attachExternalFeed({
        listener: listener,
        req: req,
        externalFeed: externalFeed,
        query: externalQuery,
        redisPrefix: redisPrefix,
        subscribe: subscribe,
        unsubscribe: unsubscribe,
        output: output,
      });

      attachExternalBoost({
        listener: listener,
        req: req,
        externalFeed: externalFeed,
        query: externalQuery,
        redisPrefix: redisPrefix,
        subscribe: subscribe,
        unsubscribe: unsubscribe,
        output: output,
      });
    }

    if (attachCloseHandler) {
      attachCloseHandler(ids.map(id => `${redisPrefix}${id}`), listener);
    }

    return listener;
  };

  /**
   * @param {any} req
   * @param {any} res
   * @return {function(string, string): void}
   */
  const streamToHttp = (req, res) => {
    const accountId = req.accountId || req.remoteAddress;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Transfer-Encoding', 'chunked');

    res.write(':)\n');

    recordStreaming(req.accountId);
    const heartbeat = setInterval(() => {
      if (res.destroyed || res.writableEnded) return;
      if (res.write(':thump\n')) recordStreaming(req.accountId);
    }, 15000);
    res.on('close', () => clearInterval(heartbeat));

    req.on('close', () => {
      log.verbose(req.requestId, `Ending stream for ${accountId}`);
      clearInterval(heartbeat);
    });

    return (event, payload) => {
      res.write(`event: ${event}\n`);
      res.write(`data: ${payload}\n\n`);
    };
  };

  /**
   * @param {any} req
   * @param {function(): void} [closeHandler]
   * @return {function(string[], function(string): void)}
   */
  const streamHttpEnd = (req, closeHandler = undefined) => (ids, listener) => {
    req.on('close', () => {
      detachExternalListener(listener);
      ids.forEach(id => {
        unsubscribe(id, listener);
      });

      if (closeHandler) {
        closeHandler();
      }
    });
  };

  /**
   * @param {any} req
   * @param {any} ws
   * @param {string[]} streamName
   * @return {function(string, string): void}
   */
  const streamToWs = (req, ws, streamName) => (event, payload) => {
    if (ws.readyState !== ws.OPEN) {
      log.error(req.requestId, 'Tried writing to closed socket');
      return;
    }

    ws.send(JSON.stringify({ stream: streamName, event, payload }));
  };

  /**
   * @param {any} res
   */
  const httpNotFound = res => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  };

  app.use(setRequestId);
  app.use(setRemoteAddress);
  app.use(allowCrossDomain);

  app.get('/api/v1/streaming/health', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK');
  });

  app.get('/api/v1/streaming/stats', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(stats));
  });

  app.use(authenticationMiddleware);
  app.use(errorMiddleware);

  app.get('/api/v1/streaming/*', (req, res) => {
    const name = channelNameFromPath(req);

    authorizeChannel(req, name, req.query).then(() => channelNameToIds(req, name, req.query)).then(({ channelIds, options }) => {
      if (options.preferencesOnly) {
        req.closePreferencesStream = () => {
          if (!res.writableEnded) {
            res.end();
          }
        };
      }

      const onSend = streamToHttp(req, res);
      const onEnd  = streamHttpEnd(req, subscriptionHeartbeat(channelIds));

      streamFrom(channelIds, req, onSend, onEnd, options.needsFiltering, options.notificationOnly, options.preferencesOnly, options.externalFeed);
    }).catch(err => {
      log.verbose(req.requestId, 'Subscription error:', err.toString());
      httpNotFound(res);
    });
  });

  const wss = new WebSocket.Server({ server, verifyClient: wsVerifyClient });

  /**
   * @typedef StreamParams
   * @property {string} [tag]
   * @property {string} [list]
   * @property {string} [domain]
   * @property {string} [only_media]
   * @property {string} [without_media]
   * @property {string} [without_bot]
   * @property {string} [id]
   * @property {string} [tagged]
   */

  // Both transports must check list ownership before installing a listener.
  // Removing a listener only needs the local key, even if the list was deleted.
  const authorizeChannel = (req, name, params) =>
    name === 'list' ? authorizeListAccess(params.list, req) : Promise.resolve();

  /**
   * @param {any} req
   * @param {string} name
   * @param {StreamParams} params
   * @return {Promise.<{ channelIds: string[], options: { needsFiltering: boolean, notificationOnly: boolean, preferencesOnly?: boolean } }>}
   */
  const channelNameToIds = (req, name, params) => new Promise((resolve, reject) => {
    const convertedName = (() => {
      const parts = name.split(':');

      if (parts[0] === 'public' && !parts.includes('bot') && !parts.includes('nobot')) {
        if ((params.without_bot === undefined && req.bot === '--- true\n') ? true : isTruthy(params.without_bot)) {
          if (parts[parts.length -1] === 'media') {
            parts.pop();
            return [...parts, 'nobot', 'media'].join(':');
          } else if (parts[parts.length -1] === 'nomedia') {
            parts.pop();
            return [...parts, 'nobot', 'nomedia'].join(':');

          } else {
            return [...parts, 'nobot'].join(':');
          }
        }
      } else if (parts[0] === 'public' && parts.includes('bot')) {
        return parts.filter(x => x !== 'bot').join(':');
      }

      return name;
    })();

    switch(convertedName) {
    case 'user':
      resolve({
        channelIds: req.deviceId ? [`timeline:${req.accountId}`, `timeline:${req.accountId}:${req.deviceId}`] : [`timeline:${req.accountId}`],
        options: { needsFiltering: false, notificationOnly: false, externalFeed: { kind: 'user' } },
      });

      break;
    case 'user:notification':
      resolve({
        channelIds: [`timeline:${req.accountId}`],
        options: { needsFiltering: false, notificationOnly: true },
      });

      break;
    case 'user:preferences':
      if (!req.accountId) {
        reject(streamingError('Missing access token', 401));
        break;
      }

      resolve({
        channelIds: [`timeline:preferences:${req.accountId}`],
        options: { needsFiltering: false, notificationOnly: false, preferencesOnly: true },
      });

      break;
    case 'public':
      if (!isEnableFederatedTimeline(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: isTootdon(req) || isStatuzer(req) ? ['timeline:public:remote'] : ['timeline:public'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:nobot':
      if (!isEnableFederatedTimeline(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: isTootdon(req) || isStatuzer(req) ? ['timeline:public:remote:nobot'] : ['timeline:public:nobot'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:index':
      resolve({
        channelIds: ['timeline:index'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:local':
      if (!isImast(req) && !isMastodonForiOS(req) && !isMastodonForAndroid(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: ['timeline:public'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:local:nobot':
      if (!isImast(req) && !isMastodonForiOS(req) && !isMastodonForAndroid(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: ['timeline:public:nobot'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:remote':
      if (!isEnableFederatedTimeline(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: ['timeline:public:remote'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:remote:nobot':
      if (!isEnableFederatedTimeline(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: ['timeline:public:remote:nobot'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:domain':
      if (!params.domain || params.domain.length === 0) {
        reject('No domain for stream provided');
      } else {
        resolve({
          channelIds: [`timeline:public:domain:${params.domain.toLowerCase()}`],
          options: { needsFiltering: true, notificationOnly: false },
        });
      }

      break;
    case 'public:domain:nobot':
      if (!params.domain || params.domain.length === 0) {
        reject('No domain for stream provided');
      } else {
        resolve({
          channelIds: [`timeline:public:domain:nobot:${params.domain.toLowerCase()}`],
          options: { needsFiltering: true, notificationOnly: false },
        });
      }

      break;
    case 'group':
      if (!params.id || params.id.length === 0) {
        reject('No group id for stream provided');
      } else {
        resolve({
          channelIds: [`timeline:group:${params.id}${!!params.tagged && params.tagged.length !== 0 ? `:${params.tagged.toLowerCase()}` : ''}`],
          options: { needsFiltering: true, notificationOnly: false },
        });
      }

      break;
    case 'public:media':
      if (!isEnableFederatedTimeline(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: isTootdon(req) || isStatuzer(req) ? ['timeline:public:remote:media'] : ['timeline:public:media'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:nobot:media':
      if (!isEnableFederatedTimeline(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: isTootdon(req) || isStatuzer(req) ? ['timeline:public:remote:nobot:media'] : ['timeline:public:nobot:media'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:local:media':
      if (!isImast(req) && !isMastodonForiOS(req) && !isMastodonForAndroid(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: ['timeline:public:media'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:local:nobot:media':
      if (!isImast(req) && !isMastodonForiOS(req) && !isMastodonForAndroid(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: ['timeline:public:nobot:media'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:remote:media':
      if (!isEnableFederatedTimeline(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: ['timeline:public:remote:media'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:remote:nobot:media':
      if (!isEnableFederatedTimeline(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: ['timeline:public:remote:nobot:media'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:domain:media':
      if (!params.domain || params.domain.length === 0) {
        reject('No domain for stream provided');
      } else {
        resolve({
          channelIds: [`timeline:public:domain:media:${params.domain.toLowerCase()}`],
          options: { needsFiltering: true, notificationOnly: false },
        });
      }

      break;
    case 'public:domain:nobot:media':
      if (!params.domain || params.domain.length === 0) {
        reject('No domain for stream provided');
      } else {
        resolve({
          channelIds: [`timeline:public:domain:nobot:media:${params.domain.toLowerCase()}`],
          options: { needsFiltering: true, notificationOnly: false },
        });
      }

      break;
    case 'public:nomedia':
      if (!isEnableFederatedTimeline(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: isTootdon(req) || isStatuzer(req) ? ['timeline:public:remote:nomedia'] : ['timeline:public:nomedia'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:nobot:nomedia':
      if (!isEnableFederatedTimeline(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: isTootdon(req) || isStatuzer(req) ? ['timeline:public:remote:nobot:nomedia'] : ['timeline:public:nobot:nomedia'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:local:nomedia':
      if (!req.accountId) {
        resolve({
          channelIds: ['timeline:index'],
          options: { needsFiltering: true, notificationOnly: false },
        });
      } else if (isImast(req) || isMastodonForiOS(req) || isMastodonForAndroid(req)) {
        resolve({
          channelIds: ['timeline:public:nomedia'],
          options: { needsFiltering: true, notificationOnly: false },
        });
      } else {
        reject('No local stream provided');
      }

      break;
    case 'public:local:nobot:nomedia':
      if (!req.accountId) {
        resolve({
          channelIds: ['timeline:index'],
          options: { needsFiltering: true, notificationOnly: false },
        });
      } else if (isImast(req) || isMastodonForiOS(req) || isMastodonForAndroid(req)) {
        resolve({
          channelIds: ['timeline:public:nobot:nomedia'],
          options: { needsFiltering: true, notificationOnly: false },
        });
      } else {
        reject('No local stream provided');
      }

      break;
    case 'public:remote:nomedia':
      if (!isEnableFederatedTimeline(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: ['timeline:public:remote:nomedia'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:remote:nobot:nomedia':
      if (!isEnableFederatedTimeline(req)) {
        reject('No local stream provided');
      }

      resolve({
        channelIds: ['timeline:public:remote:nobot:nomedia'],
        options: { needsFiltering: true, notificationOnly: false },
      });

      break;
    case 'public:domain:nomedia':
      if (!params.domain || params.domain.length === 0) {
        reject('No domain for stream provided');
      } else {
        resolve({
          channelIds: [`timeline:public:domain:nomedia:${params.domain.toLowerCase()}`],
          options: { needsFiltering: true, notificationOnly: false },
        });
      }

      break;
    case 'public:domain:nobot:nomedia':
      if (!params.domain || params.domain.length === 0) {
        reject('No domain for stream provided');
      } else {
        resolve({
          channelIds: [`timeline:public:domain:nobot:nomedia:${params.domain.toLowerCase()}`],
          options: { needsFiltering: true, notificationOnly: false },
        });
      }

      break;
    case 'group:media':
      if (!params.id || params.id.length === 0) {
        reject('No group id for stream provided');
      } else {
        resolve({
          channelIds: [`timeline:group:media:${params.id}${!!params.tagged && params.tagged.length !== 0 ? `:${params.tagged.toLowerCase()}` : ''}`],
          options: { needsFiltering: true, notificationOnly: false },
        });
      }

      break;
    case 'group:nomedia':
      if (!params.id || params.id.length === 0) {
        reject('No group id for stream provided');
      } else {
        resolve({
          channelIds: [`timeline:group:nomedia:${params.id}${!!params.tagged && params.tagged.length !== 0 ? `:${params.tagged.toLowerCase()}` : ''}`],
          options: { needsFiltering: true, notificationOnly: false },
        });
      }

      break;
    case 'direct':
      resolve({
        channelIds: [`timeline:direct:${req.accountId}`],
        options: { needsFiltering: false, notificationOnly: false },
      });

      break;
    case 'hashtag':
      if (!params.tag || params.tag.length === 0) {
        reject('No tag for stream provided');
      } else {
        resolve({
          channelIds: [`timeline:hashtag:${params.tag.toLowerCase()}`],
          options: { needsFiltering: true, notificationOnly: false },
        });
      }

      break;
    case 'hashtag:local':
      // Fedibird does not subscribe to timeline:hashtag:<tag>:local.
      // This sink is never published to, so the compatible stream stays empty
      // even if a later change publishes the upstream local channel.
      if (!params.tag || params.tag.length === 0) {
        reject('No tag for stream provided');
      } else {
        resolve({
          channelIds: [`timeline:fedibird:empty:hashtag:local:${params.tag.toLowerCase()}`],
          options: { needsFiltering: true, notificationOnly: false },
        });
      }

      break;
    case 'list':
      resolve({
        channelIds: [`timeline:list:${params.list}`],
        options: { needsFiltering: false, notificationOnly: false, externalFeed: { kind: 'list', listId: String(params.list) } },
      });

      break;
    default:
      reject('Unknown stream type');
    }
  });

  /**
   * @param {string} channelName
   * @param {StreamParams} params
   * @return {string[]}
   */
  const streamNameFromChannelName = (channelName, params) => {
    if (channelName === 'list') {
      return [channelName, params.list];
    } else if (['hashtag', 'hashtag:local'].includes(channelName)) {
      return [channelName, params.tag];
    } else if (channelName.startsWith('public:domain')) {
      return [channelName, params.domain];
    } else if (channelName.startsWith('group')) {
      return [channelName, params.id, params.tagged];
    } else {
      return [channelName];
    }
  };

  /**
   * @typedef WebSocketSession
   * @property {boolean} ended
   * @property {Map<string, { count: number }>} pending
   * @property {any} socket
   * @property {any} request
   * @property {Object.<string, { listener: function(string): void, stopHeartbeat: function(): void }>} subscriptions
   */

  /**
   * @param {WebSocketSession} session
   * @param {string} channelName
   * @param {StreamParams} params
   */
  const subscribeWebsocketToChannel = async (session, channelName, params) => {
    const { socket, request, subscriptions, pending } = session;
    let key;
    let generation;

    try {
      // Resolve the same local key as unsubscribe, in frame order, before any
      // database work. Requests share a generation until unsubscribe so that
      // aliases (user and user:notification) still race to first success.
      const { channelIds, options } = await channelNameToIds(request, channelName, params);

      if (session.ended || socket.readyState !== socket.OPEN) return;

      key = channelIds.join(';');
      generation = pending.get(key) || { count: 0 };
      generation.count += 1;
      pending.set(key, generation);

      await checkScopes(request, channelName);
      await authorizeChannel(request, channelName, params);

      if (session.ended || socket.readyState !== socket.OPEN || pending.get(key) !== generation || subscriptions[key]) {
        return;
      }

      if (options.preferencesOnly) {
        request.closePreferencesStream = () => {
          if (socket.readyState === socket.OPEN) {
            socket.close();
          }
        };
      }

      const onSend        = streamToWs(request, socket, streamNameFromChannelName(channelName, params));
      const stopHeartbeat = subscriptionHeartbeat(channelIds);
      const listener      = streamFrom(channelIds, request, onSend, undefined, options.needsFiltering, options.notificationOnly, options.preferencesOnly, options.externalFeed);

      subscriptions[key] = {
        listener,
        stopHeartbeat,
      };
    } catch (err) {
      if (session.ended || socket.readyState !== socket.OPEN || (key && pending.get(key) !== generation)) return;

      log.verbose(request.requestId, 'Subscription error:', err.toString());
      socket.send(JSON.stringify({ error: err.toString() }));
    } finally {
      if (generation && pending.get(key) === generation) {
        generation.count -= 1;
        if (generation.count === 0) pending.delete(key);
      }
    }
  };

  /**
   * @param {WebSocketSession} session
   * @param {string} channelName
   * @param {StreamParams} params
   */
  const unsubscribeWebsocketFromChannel = ({ socket, request, subscriptions, pending }, channelName, params) =>
    channelNameToIds(request, channelName, params).then(({ channelIds }) => {
      log.verbose(request.requestId, `Ending stream from ${channelIds.join(', ')} for ${request.accountId}`);

      const key = channelIds.join(';');
      const subscription = subscriptions[key];

      pending.delete(key);

      if (!subscription) {
        return;
      }

      const { listener, stopHeartbeat } = subscription;

      deactivatePreferencesTicket(listener);
      detachExternalListener(listener);

      channelIds.forEach(channelId => {
        unsubscribe(`${redisPrefix}${channelId}`, listener);
      });

      stopHeartbeat();

      delete subscriptions[key];
    }).catch(err => {
      if (socket.readyState !== socket.OPEN) return;
      log.verbose(request.requestId, 'Unsubscription error:', err);
      socket.send(JSON.stringify({ error: err.toString() }));
    });

  /**
   * @param {WebSocketSession} session
   */
  const subscribeWebsocketToSystemChannel = ({ socket, request, subscriptions }) => {
    const accessTokenChannelId = `timeline:access_token:${request.accessTokenId}`;
    const systemChannelId = `timeline:system:${request.accountId}`;

    const listener = createSystemMessageListener(request, {

      onKill () {
        socket.close();
      },

    });

    subscribe(`${redisPrefix}${accessTokenChannelId}`, listener);
    subscribe(`${redisPrefix}${systemChannelId}`, listener);

    subscriptions[accessTokenChannelId] = {
      listener,
      stopHeartbeat: () => {
      },
    };

    subscriptions[systemChannelId] = {
      listener,
      stopHeartbeat: () => {},
    };
  };

  /**
   * @param {string|string[]} arrayOrString
   * @return {string}
   */
  const firstParam = arrayOrString => {
    if (Array.isArray(arrayOrString)) {
      return arrayOrString[0];
    } else {
      return arrayOrString;
    }
  };

  wss.on('connection', (ws, req) => {
    const location = url.parse(req.url, true);

    req.requestId     = uuid.v4();
    req.remoteAddress = ws._socket.remoteAddress;

    ws.isAlive = true;

    recordStreaming(req.accountId);
    ws.on('pong', () => {
      if (!ws.isAlive) recordStreaming(req.accountId);
      ws.isAlive = true;
    });

    /**
     * @type {WebSocketSession}
     */
    const session = {
      socket: ws,
      request: req,
      subscriptions: {},
      pending: new Map(),
      ended: false,
    };

    const onEnd = () => {
      if (session.ended) return;
      session.ended = true;
      session.pending.clear();

      const keys = Object.keys(session.subscriptions);

      keys.forEach(channelIds => {
        const { listener, stopHeartbeat } = session.subscriptions[channelIds];

        deactivatePreferencesTicket(listener);
        detachExternalListener(listener);

        channelIds.split(';').forEach(channelId => {
          unsubscribe(`${redisPrefix}${channelId}`, listener);
        });

        stopHeartbeat();
        delete session.subscriptions[channelIds];
      });
    };

    ws.on('close', onEnd);
    ws.on('error', onEnd);

    ws.on('message', data => {
      const json = parseJSON(data);

      if (!json) return;

      const { type, stream, ...params } = json;

      if (type === 'subscribe') {
        subscribeWebsocketToChannel(session, firstParam(stream), params);
      } else if (type === 'unsubscribe') {
        unsubscribeWebsocketFromChannel(session, firstParam(stream), params);
      } else {
        // Unknown action type
      }
    });

    subscribeWebsocketToSystemChannel(session);

    if (location.query.stream) {
      subscribeWebsocketToChannel(session, firstParam(location.query.stream), location.query);
    }
  });

  setInterval(() => {
    let count = 0;

    wss.clients.forEach(ws => {
      if (ws.isAlive === false) {
        ws.terminate();
        return;
      }

      count++;
      ws.isAlive = false;
      ws.ping('', false);
    });

    stats = { ...stats, connectionCounts: count };
  }, 30000);

  attachServerWithConfig(server, address => {
    log.warn(`Worker ${workerId} now listening on ${address}`);
  });

  const onExit = () => {
    log.warn(`Worker ${workerId} exiting`);
    server.close();
    process.exit(0);
  };

  const onError = (err) => {
    log.error(err);
    server.close();
    process.exit(0);
  };

  process.on('SIGINT', onExit);
  process.on('SIGTERM', onExit);
  process.on('exit', onExit);
  process.on('uncaughtException', onError);
};

/**
 * @param {any} req
 * @return {boolean}
 */
const isEnableFederatedTimeline = (req) => {
  return req.enableFederatedTimeline;
};

/**
 * @param {any} req
 * @return {boolean}
 */
const isTootdon = (req) => {
  return req.applicationName == '◆ Tootdon ◆';
};

/**
 * @param {any} req
 * @return {boolean}
 */
const isStatuzer = (req) => {
  return req.applicationName == 'Statuzer';
};

/**
 * @param {any} req
 * @return {boolean}
 */
const isImast = (req) => {
  return req.website == 'https://cinderella-project.github.io/iMast/';
};

/**
 * @param {any} req
 * @return {boolean}
 */
 const isMastodonForiOS = (req) => {
  return req.applicationName == 'Mastodon for iOS';
};

/**
 * @param {any} req
 * @return {boolean}
 */
 const isMastodonForAndroid = (req) => {
  return req.applicationName == 'Mastodon for Android';
};

/**
 * @param {any} server
 * @param {function(string): void} [onSuccess]
 */
const attachServerWithConfig = (server, onSuccess) => {
  if (process.env.SOCKET || process.env.PORT && isNaN(+process.env.PORT)) {
    server.listen(process.env.SOCKET || process.env.PORT, () => {
      if (onSuccess) {
        fs.chmodSync(server.address(), 0o666);
        onSuccess(server.address());
      }
    });
  } else {
    server.listen(+process.env.PORT || 4000, process.env.BIND || '127.0.0.1', () => {
      if (onSuccess) {
        onSuccess(`${server.address().address}:${server.address().port}`);
      }
    });
  }
};

/**
 * @param {function(Error=): void} onSuccess
 */
const onPortAvailable = onSuccess => {
  const testServer = http.createServer();

  testServer.once('error', err => {
    onSuccess(err);
  });

  testServer.once('listening', () => {
    testServer.once('close', () => onSuccess());
    testServer.close();
  });

  attachServerWithConfig(testServer);
};

onPortAvailable(err => {
  if (err) {
    log.error('Could not start server, the port or socket is in use');
    return;
  }

  throng({
    workers: numWorkers,
    lifetime: Infinity,
    start: startWorker,
    master: startMaster,
  });
});
