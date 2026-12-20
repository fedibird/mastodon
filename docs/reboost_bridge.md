# Temporary reboost bridge for #1008

Release branch only. Do not merge into fedibird. This procedure assumes one host, one shared queue set and a clean #1008 baseline. The target is cc6049dfea490db07053ddbb3408f1fe22d5ae06. Recheck the baseline, migrations and queue inventory if any revision changes.

## Deployment contract

* Stage separate immutable full builds for the bridge and target, including their assets. Retain previous hashed assets. Back up and verify restore readiness before applying the five forward migrations. Keep the expanded schema throughout rollback.
* Set REBOOST_BRIDGE_STATE in **every bridge process before boot**, including runners, to one absolute local file readable by the service and writable only by the operator. An unset variable runs the normal integrated behavior and is unsafe during mixed operation. Check effective process environments and actual working directories. A missing file or invalid value aborts bridge boot.
* Create the file containing standby before any bridge boot. Keep #1008 Web serving. Replace consumers first. Standby uses the legacy Announce, Undo and normal boost paths. It refuses bridge Web boost mutations and rejects new Sidekiq payloads before publication. A rejected enqueue is a failed job requiring investigation. Do not discard retries.
* During standby, the pre-activation fallback is #1008 only if no new-format jobs or operations have escaped. Check queues, scheduled, retry and dead sets, work in progress and durable operation and hold records. If uncertain, keep traffic paused and investigate.
* Stop old producers including Web, scheduler, cron and ad hoc jobs. Quiet and drain all old and standby workers, including active legacy ActivityPub jobs. Verify clean exits, restart policies and process inventory independently of Redis heartbeats. Prevent automatic restart of #1008. Do not proceed on an unknown or missing consumer.
* **Point of no return** — atomically rename a file containing ready over standby on the same filesystem. Persist it across reboots. Never revert it, unset it for bridge processes or restart #1008 after this point. The file does not enforce monotonicity or discover consumers. This is an operator barrier.
* Start ready bridge consumers, including a fresh scheduler to evaluate the schedule, then bridge Web. Check normal boost, withdrawal, explicit reboost denial, queues, errors and DB connection capacity. Once healthy, switch to the target with only one scheduler active.
* For rollback after activation, switch Web and consumers back to this bridge with ready retained. Keep the scheduler running on compatible code. Existing work may finish and remote Announce processing remains enabled. New explicit local reboosts are refused. Inspect operation states, delivery backlog, retries and dead jobs before reattempting the target. This rollback does not undo completed federation.

## Nightly rehearsal on 2026-12-20 JST

Private test cluster on Nightly, Ruby 4.0.10, test Rails environment, empty #1008 schema migrated forward, private PostgreSQL and Redis, separate Unix sockets for Puma, Sidekiq concurrency 2. No public service, production data or outgoing delivery. Run the bridge specs in spec/lib/reboost_bridge_spec.rb and spec/controllers/api/v1/statuses/reboost_bridge_spec.rb with seed 30889.

1. Run #1008 Web and Sidekiq alongside standby Sidekiq. From a standby client attempt all five new worker classes and RemovalWorker with withdrawal_id. Verify rejection of all six and processing of ordinary RemovalWorker. Stop standby and check the old Web again.
2. Replace standby, drain and stop all processes, activate ready, then run bridge Web and workers followed by target workers and Web. Check GET /api/v1/timelines/public?limit=40 at each Web start.
3. Stop target consumers and queue seven jobs from target code. Use a disabled synthetic account with a pending operation, a withdrawing operation with an absent wrapper, missing IDs for remote apply, federation and ordered delivery, one scheduler job and one delayed resume. Stop target Web and start ready bridge consumers and Web.
4. Match all seven JIDs to the rollback worker PID. Verify cancellation with reboost_disabled, recorded removal_finished_at, empty scheduled, retry and dead sets, then switch forward again. With DB_POOL=2 one delayed job retried on connection timeout and succeeded. With DB_POOL=5 the complete run passed with zero failed attempts.

The periodic timer was disabled during the process test. Its configuration was tested by rendering the scheduler YAML in both phases. This exercise does not test production load, delivery to other servers, production service supervision or a public traffic switch.
