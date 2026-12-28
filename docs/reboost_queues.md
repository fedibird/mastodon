# Dedicated reboost queues

By default both reboost jobs use `push`. To isolate them from ordinary fan-out,
start a separate Sidekiq process on the **same Redis and database** first.

```sh
bundle exec sidekiq -c 5 -q reboost_federation,3 -q reboost_delivery,1
```

Verify that the new PID consumes exactly these queues and that existing
consumers still cover `push` and `default`. Keep the existing general workers.
The weights favor planning new operations when many inbox jobs are queued.
Choose concurrency for available database connections, memory and HTTP load.

Then set `REBOOST_DEDICATED_QUEUES=true` on every Rails producer including
Web, workers, scheduler and CLI. Restart through the site's release procedure.
Check queue consumers, latency, retry counts and a test operation through
both stages. The admin check detects missing queues. Verify PID isolation
separately. Only shared-inbox Undo and Announce pairs use the ordered queue.
Ordinary ActivityPub delivery continues on `push`.

For rollback, disable the flag on all producers and restart them. Leave both
new queues served by compatible workers until queued, in-flight, scheduled,
retry and manually replayable jobs are accounted for. Old jobs keep their
serialized queue, including jobs retried after a deployment. Do not clear or
rewrite queued payloads. Preserve the ordered job as a single retry unit.

Run `bundle exec rspec spec/workers/reboost/queue_routing_spec.rb` in separate
test processes with the flag unset and with it set to `true`.
