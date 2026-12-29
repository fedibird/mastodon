# Media cache eviction

Port of Mastodon's CacheBuster method selection and MediaAttachment destroy notifications.
Set CACHE_BUSTER_ENABLED=true and CACHE_BUSTER_MEDIA_ENABLED=true on web and workers.
Restart both. By default media notifications are disabled. The pull queue must run.

* Standard URL mode uses CACHE_BUSTER_HTTP_METHOD (GET by default, POST, PURGE
  or DELETE). Set the existing secret and header together for authenticated
  requests. Use a dedicated cache host that accepts the configured method.
  Never aim DELETE at an origin. Redirects are rejected. Signed query strings
  are skipped. Check legacy GET integrations that relied on a dummy header.
* For generation-aware eviction set CACHE_BUSTER_MEDIA_ENDPOINT to the fixed
  HTTPS purge URL and CACHE_BUSTER_MEDIA_KEY_FILE to a dedicated readable
  file containing 64 lowercase hex characters. In this mode only the decimal
  attachment ID is queued and no media URL is sent on destruction. The receiver
  authenticates the text body purge-v1:epoch:id:all:mac, where mac is lowercase
  HMAC-SHA256 hex over all preceding fields joined by colons, using the trimmed
  key as ASCII. Only 204 acknowledges the request. Keep clocks synchronized.

The worker checks that the row is gone. One hard deletion invalidates every
generation. A rollback sends nothing. This is asynchronous storage cleanup.
Keep the live visibility check for soft deletion, edits, expiry, suspension,
queue failures and origin failures. Monitor enqueue warnings and failed jobs.
There is no transactional outbox. A lost enqueue can leave inaccessible files
until normal cache eviction. Drain retries before disabling the worker.
