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

## Isolating ordinary fan-out

Independently of the reboost switch, an operator can route DistributionWorker
to a separate process. Start a compatible consumer on the same DB and Redis
first, for example `bundle exec sidekiq -c 5 -q distribution`. Confirm the PID
serves only this queue, with no overlap with ingress, default or push. Keep the
existing consumers for default, priority, ingress and reboost jobs.

Set `DISTRIBUTION_DEDICATED_QUEUE=true` on all producers at startup. With the
flag absent, the existing default queue remains in use. PriorityDistributionWorker
keeps priority. ActivityPub::DistributionWorker and synchronous calls are unchanged.
Confirm the consumer check, actual job PIDs, queue age, retries and DB capacity.
Test both flags independently in fresh processes with the routing spec above.

To revert, restore default routing on every producer and keep the distribution
consumer running until pending, in-flight, scheduled, retry and replayable jobs
have been accounted for. Do not migrate or delete serialized jobs.
