# ActivityPub delivery attempts

For the normal, low priority and ordered reboost workers, look for the
`ap_delivery` JSON event at info level. Group by the first 16 hexadecimal
characters of SHA-256 of the ASCII Sidekiq JID. One job can make several
attempts. The log does not include the destination, payload, account, raw JID
or exception message. Collection is best effort. Missing events are unknown.

* `accepted` means HTTP 2xx, including 202. It does not establish display,
  processing, or acceptance of a follow request.
* `rejected` is a final HTTP rejection. `failed` is an outstanding error,
  possibly retryable. `blocked` means host validation failed.
* `skipped` carries the local reason. A Stoplight refusal precedes a
  `deferred` event only if Sidekiq acknowledges scheduling. Worker completion
  alone does not imply HTTP acceptance. `expired` ends a prolonged suppression.
* `exhausted` records the Sidekiq terminal callback. It cannot rule out a
  prior remote receipt after a read timeout.

`started` marks the HTTP client invocation. `part` counts deliveries within
one execution. `retry_count` is zero at the first attempt. `deferrals` counts
prior successful deferrals. `next_at` is a Unix timestamp in seconds.

A pre-send RedLight schedules the same JID, queue, arguments and retry state
after 60 seconds plus 1–30 seconds of jitter. Repeated deferrals back off
exponentially to one hour plus jitter. The last delay is clipped to 72 hours
from creation. A still closed circuit at that deadline triggers terminal
handling. Real errors and enqueue failures use the ordinary Sidekiq policy.
Scheduling and acknowledgement do not confer exactly-once delivery.

An ordered reboost resumes a deferred Announce only after its Undo returned
success in the same retry round. Revalidate cancellation and the live wrapper
before Announce. An actual transient failure starts the next round at Undo.
Older workers ignore the extra top-level Sidekiq fields and use the original
retry and Undo rules. No DB change or new queue is needed. A downgrade may
therefore replay an Undo or consume a retry on a red circuit.
