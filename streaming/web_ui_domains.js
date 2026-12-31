// @ts-check

const { domainToASCII } = require('node:url');

const { getDomain } = require('tldts');

/** @param {string} value */
const splitHosts = value => value.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

/** @param {string} value */
const hostname = value => {
  if (!value || value.length > 253 || domainToASCII(value) !== value ||
      !value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      /^[\d.]+$/.test(value)) throw new Error('Invalid Web UI DNS hostname');
  return value;
};

// Only an explicit boot-time opt-in admits a candidate. Forwarded headers and
// Origin are never used to construct the allowlist.
/** @param {NodeJS.ProcessEnv} env */
const configure = env => {
  const raw = env.WEB_UI_DOMAINS || '';
  const hosts = splitHosts(raw);
  const legacy = new Set();
  const trustedPeers = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
  if (env.WEB_UI_DOMAINS_ENABLED !== 'true') {
    return { enabled: false, candidates: new Set(hosts.map(domainToASCII).filter(Boolean)), legacy, trustedPeers };
  }

  const candidates = new Set(hosts.map(hostname));
  if (!hosts.length || candidates.size !== hosts.length || /[^\x00-\x7F]/.test(raw)) {
    throw new Error('Expected distinct ASCII WEB_UI_DOMAINS');
  }

  const local = (env.LOCAL_DOMAIN || '').toLowerCase();
  const web = (env.WEB_DOMAIN || local).toLowerCase();
  const parent = hostname(web.replace(/:\d+$/, ''));
  const domain = getDomain(parent, { allowPrivateDomains: true });
  const names = [local, web, ...splitHosts(env.ALTERNATE_DOMAINS || '')];
  if (env.STREAMING_API_BASE_URL) names.push(new URL(env.STREAMING_API_BASE_URL).host);
  for (const name of names) {
    const bare = hostname(name.replace(/:\d+$/, ''));
    if (candidates.has(bare)) throw new Error('Web UI host overlaps an existing host');
    legacy.add(name);
    if (bare === name) legacy.add(bare + ':443');
    if (name === bare + ':443') legacy.add(bare);
  }
  for (const host of candidates) {
    if (!domain || !host.endsWith('.' + parent) || getDomain(host, { allowPrivateDomains: true }) !== domain) {
      throw new Error('Invalid Web UI subdomain');
    }
  }
  return { enabled: true, candidates, legacy, trustedPeers };
};

const configured = configure(process.env);

const invalid = () => {
  throw Object.assign(new Error('Invalid streaming entrance'), { status: 401 });
};

/**
 * @param {any} req
 * @param {{enabled:boolean, candidates:Set<string>, legacy:Set<string>, trustedPeers:Set<string>}} config
 * @returns {string|null}
 */
const requestOrigin = (req, config = configured) => {
  if (!config.enabled && !config.candidates.size) return null;
  const headers = req.headers;
  const raw = String(headers.host || '').toLowerCase();
  const host = raw.replace(/:\d+$/, '').replace(/\.$/, '');
  if (!config.enabled) {
    if (config.candidates.has(host)) invalid();
    return null;
  }

  if (headers.forwarded !== undefined ||
      (headers['x-forwarded-host'] !== undefined && String(headers['x-forwarded-host']).toLowerCase() !== raw)) invalid();
  if (config.legacy.has(raw)) return null;
  if (!config.candidates.has(host) || (raw !== host && raw !== host + ':443')) invalid();

  const peer = req.socket?.remoteAddress;
  const forwarded = Object.keys(headers).some(key => key.startsWith('x-forwarded-'));
  if (forwarded && !config.trustedPeers.has(peer)) invalid();
  if (headers['x-forwarded-ssl'] !== undefined && headers['x-forwarded-ssl'] !== 'on') invalid();
  if (headers['x-forwarded-port'] !== undefined && headers['x-forwarded-port'] !== '443') invalid();
  if (headers['x-forwarded-proto'] !== undefined ? headers['x-forwarded-proto'] !== 'https' : !req.socket?.encrypted) invalid();
  const origin = 'https://' + host;
  if (headers.origin !== undefined && headers.origin !== origin) invalid();
  return origin;
};

// The parameter is the verified HTTPS origin or SQL NULL on legacy paths.
// A missing activation must never put a bound token into the legacy branch.
/** @param {number} position */
const bindingSQL = position => `(
  CASE WHEN oauth_access_tokens.requires_session IS TRUE THEN
    $${position}::text IS NOT NULL
    AND (oauth_access_tokens.expires_in IS NULL OR oauth_access_tokens.created_at + oauth_access_tokens.expires_in * interval '1 second' > CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    AND (SELECT count(*) = 1 AND bool_and(sa.user_id = oauth_access_tokens.resource_owner_id AND sa.issued_origin = $${position})
           FROM session_activations sa WHERE sa.access_token_id = oauth_access_tokens.id)
  ELSE $${position}::text IS NULL END
)`;

module.exports = { configure, requestOrigin, bindingSQL };
