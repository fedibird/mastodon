// @ts-check

const { domainToASCII } = require('node:url');

// No production switch in P4. Only tests inject an open configuration. Never
// accept the client Origin or a forwarded host as proof of an entrance.
const closed = {
  enabled: false,
  candidates: new Set((process.env.WEB_UI_DOMAINS || '').split(',').map(s => domainToASCII(s.trim()).toLowerCase()).filter(Boolean)),
  legacy: new Set(),
  trustedPeers: new Set(),
};

const invalid = () => {
  throw Object.assign(new Error('Invalid streaming entrance'), { status: 401 });
};

/**
 * @param {any} req
 * @param {{enabled:boolean, candidates:Set<string>, legacy:Set<string>, trustedPeers:Set<string>}} config
 * @returns {string|null}
 */
const requestOrigin = (req, config = closed) => {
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

module.exports = { requestOrigin, bindingSQL };
