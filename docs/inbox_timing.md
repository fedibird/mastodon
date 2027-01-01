# ActivityPub Inbox synchronous timing

The optional instrumentation covers only the Inbox create controller, from its
first around callback to return or exception. It does not change federation
acceptance, signature verification, Sidekiq routing, queueing or retries.

## Enable and collect

- Default: disabled. Set `FEDIBIRD_INBOX_TIMING_SAMPLE_PERMILLE=10` (1%) in the
  Web process environment at its next approved start/cutover. Values 0 through
  1000 are accepted; malformed values disable sampling. Restart/replace only the
  Web process as required by your existing deployment procedure.
- Start with a brief Nightly test at 1000 (100%) on low-volume controlled traffic;
  use 10 for a longer real-traffic trial. For production, start at 1–10 with an
  approved time window and compare CPU, latency, log throughput and queue
  pressure against the disabled baseline. Revert to 0 if impact is observed.
- A worker admits at most 60 observations in its own 60-second window. Very
  high traffic or a short window can bias sampling. The cap is per process,
  not global; completions can bunch together or continue after the window.
- Disabled requests do not call a sampling clock, random generator or logger.
  Selected requests use monotonic wall time and one fixed JSON info log; no
  extra database, Redis, HTTP, metric store or Sidekiq operation is introduced.
  Logger output may be buffered or filtered; absence of a record is not evidence
  that the request never arrived.

On the server, restrict log access and the time window. The offline script reads
stdin and returns only aggregates, with bounded histogram buckets (percentile
upper bounds, in microseconds), even if a record includes a request tag:

```sh
journalctl -u YOUR_WEB_UNIT --since '10 minutes ago' -o cat --no-pager |
  ruby script/summarize_inbox_timing.rb
```

Only the new fixed-schema `fedibird_inbox_timing ` messages are aggregated.
No Activity contents, URI, signature, account identifier, job identifier,
headers or exception text are included in the new message. Existing Rails
logger tags and existing application logs are unaffected; keep raw logs local.
The collector reports malformed entries without echoing them.

## Interpret the measurements

| Stage | Scope |
| --- | --- |
| total | Controller callback and action wall time, including unclassified work |
| unknown_actor | Body read/parse and unknown Delete/Update shortcut |
| signature | Synchronous signature requirement, including signature processing |
| signature_params | Initial signature header parsing (not memoized reads) |
| digest | Body digest verification |
| key_lookup | Key-ID domain check and local account lookup, including fetch fallback |
| key_guard | Stoplight wrapper, including any executed block |
| key_resolution | Executed key fetch, account resolution or refresh block; may include database and network |
| signature_crypto | RSA verification and any retries |
| key_refresh | Account public-key refresh attempt |
| upgrade | Account upgrade and delivery-failure reset |
| delivery_reset | Delivery failure reset |
| collection_sync | Collection-Synchronization processing, when requested |
| collection_prepare | Header parsing and synchronization preparation, including possible enqueue |
| enqueue | Activity processing worker selection and synchronous client enqueue |

Stages are inclusive, nested, and cumulative per request: **do not sum all
stages**. The stage histogram is conditional on the stage running; stage-call
counts can exceed the number of measured requests. `job_id_returned` and
`no_job_id` distinguish the return value of the processing worker's enqueue
call, not durable delivery or asynchronous execution. `null` means the call
did not return (including early acceptance). A raised error is reported as
`raised` with no status because controller exception handling can happen
outside the measurement callback.

Compare Rails service time with Nginx upstream timings and 499/502/504 counts
to distinguish requests that waited for a Web worker from expensive work
inside the controller. This does **not** measure socket backlog, request time
before controller execution, remote HTTP time separately from the key-resolution
service, or time waiting/running in Sidekiq. Compare cold and warm windows
separately and do not infer causation from an unmatched sample.

No Inbox-specific Puma or routing changes are required. Consider separation
only after comparing those measured stages, backlog and user-facing latency.
