# Optional Sidekiq ingress startup limit

The default is off. Set `SIDEKIQ_INGRESS_STARTUP_LIMIT=true` on Sidekiq servers
before startup to enable it. The switch is independent of the deployment
strategy, distribution queue, and reboost queues. Only the 50-thread general
capsule serving default, ingress, mailers, priority, pull and push is limited.
Use Sidekiq 8.1.8 with BasicFetch. A conflicting custom fetcher or a different
version fails startup when explicitly enabled.

For 20 seconds from the first fetch, at most six live threads per capsule
include ingress in their blocking Redis request. All other queues retain
their relative ordering. After expiry the next fetch includes all queues.
This does not limit jobs per second. Inspect the ingress_startup begin and
end events, queue age and process heartbeats. Disable by removing the
setting or setting it to false before the next start.

Run `bundle exec rspec --options /dev/null spec/lib/mastodon/ingress_startup_fetch_spec.rb`
to exercise the actual fetcher with in-memory queues and a simulated clock.
The options override skips the project-wide Rails seed hooks for this isolated run.
