# Account gallery candidate-driven query — performance investigation

2027-01-02 JST. Follow-up to #1094. The initial synthetic SQL proof of concept is followed by the draft implementation of the sidecar and staged synchronization. The request contract remains unchanged; candidate retrieval is disabled until explicit completeness validation. No deployment approval is implied.

## Why the account history scan is insufficient

Current opt-in retrieval scans the requested account's permitted statuses and tests attachment/card existence. This prevents global scans but still needs to scan the full history when few or no posts match. `statuses.ordered_media_attachment_ids IS NOT NULL` is not an equivalent media test: NULL is valid for older unordered attachments. `preview_cards_statuses` currently has only the `(status_id, preview_card_id)` index, is not unique, and has no FK to either source. It lacks the author dimension. `media_attachments` already has `(account_id, status_id DESC)`.

Compare the following alternatives:

1. Current account/status scan (owner uses active/expired branches).
2. Global video-first using an eligible-card partial index and reverse association index. This avoids scanning the whole author history but work scales with all eligible cards across the instance. Reject as the default.
3. Add `account_id` to every card association, then use `(account_id, status_id DESC, preview_card_id)`. Card type/URL stay live; but every old card association must be backfilled, owner changes synchronized, and link-only accounts still yield large scans.
4. Sparse video-only sidecar `(status_id, preview_card_id)` PK + `(account_id, status_id DESC)` index. Only eligible video associations contribute rows; the benchmark rechecks the live attachment/card/quote and owner conditions. Reuse the existing attachment index; no backfill of statuses or all card association rows. A reverse index on source associations `(preview_card_id, status_id)` is needed for shared-card lifecycle and a reverse index on the sidecar may be needed for maintenance. Their sizes must be included in rollout planning.
5. A stored eligibility flag on `statuses` and partial account/status index is the fastest read design in this experiment. PostgreSQL can add a constant default without rewriting the existing heap, but positive rows still need updates, concurrent index build scans the large statuses table, and every change in attachment/card membership must maintain the summary. Updating an indexed predicate can prevent HOT updates; measure WAL/index churn and contention with status edits. In real design separate attachment and external-video bits would allow future membership/filter contexts without changing legacy `only_media`.

Recommended first implementation: sparse sidecar, with candidate-driven paging and an adaptive permitted-ID probe for non-owner reads. Do not use visibility or the sidecar itself as an authorization source. Recheck the full live permission scope and media predicates. The exact same SQL statement must select the branches and merge their results.

## Paging and filtering

- Bound candidate ranges by the actual account and strict max/min/since boundaries. Distinct status IDs in each source before limit. Join the current permitted scope by ID; apply *all* filters, including quote/tag/reply/boost and personal/expired policy, before taking N unique IDs from each branch. Merge with `UNION`, order and limit again. Each branch's top N is sufficient for the top N of a union; reversing is only for the final ascending/min_id page. The owner can read expired rows via point lookup, so the extra expired-status index in #1094 may be unnecessary once this path is complete. Pinned/fetch may retain the existing bounded paths.
- A candidate-driven query can be slower when many candidate rows all fail permission/tag/other filters. The adaptive query first probes up to 257 rows in each candidate range; only if the combined count exceeds 256 does it take at most 257 permitted IDs (without media filtering). Duplicate candidates can overestimate the probe count, which changes only the strategy, not membership. If there are <=256, this is the **complete** permitted set, so check media membership against those IDs. Otherwise use candidate-first. A materialized CTE and one-time filters keep the choice in the same SQL snapshot. Do not silently cap a partially scanned permitted set. The threshold is experimental, not a user-facing constant or proven production setting. For owner/tagged/reply/boost/hide-personal paths the permission probe splits active and expired ranges; plain owner pages remain candidate-first. Benchmark sparse tags and nontrivial visibility shapes with actual Rails relations before enabling.

## Synchronization and deployment gate

- Prefer a sidecar row only for a currently eligible video/card association. The PoC uses the exact stored type+HTTPS URL condition and excludes quoted posts to avoid a quote-only history scan. Permissions, deletion and expiration remain live; the query always validates current source data. Matching rows must never be omitted when readiness is on. The source permits duplicate pairs; distinguish removal of the last association from removal of one duplicate. Sidecar entries should be unique per pair.
- Card ingestion is asynchronous and cards are shared; `FetchLinkCardService` can update card type and URL. A card may become eligible or ineligible at refresh, and bulk clear/delete paths must be caught (including `PreviewCardsStatus.delete_all`, `PreviewCard.delete_all`). Account merge can actually change `statuses.account_id` in `AccountMerging#merge_with!` and the maintenance CLI. Quote may be nullified later; synchronize that transition if the sidecar excludes quotes. Do not rely only on Rails after-save callbacks, nor on asynchronous eventual consistency for completeness once ready.
- Separate migration phases: small projection table/unique pair and candidate indexes; concurrently create source reverse and eligible-card indexes separately; install transactional maintenance compatible with old Web/Sidekiq writers and schema load; keep readiness off. The existing expired-status index is retained for fallback and owner permission probes. Design lock ordering across card/status/association/candidate updates, measure shared-card fan-out, and verify duplicate, direct SQL delete, orphan and account merge races. If using reference counts or locks, include initial backfill and retry behavior. An old snapshot must not omit a new eligible pair or revive stale rows indefinitely. Test status edit/destroy versus card update, duplicate simultaneous add/remove, and card type/URL transitions in independent sessions. Use current live data for recheck; no sidecar fields authorize a response.
- Backfill only eligible cards/associations in bounded committed ranges with resume checkpoints, explicit retry for lock timeout, and an anti-join reconciliation in both directions (missing, wrong owner/eligibility, excess rows). Do not mark ready simply on completion of a batch cursor or create a global unconditional backfill at deploy time. For exceptional shared cards bound fan-out, lock time and WAL. Verify old/new writer overlap, `schema:load` and migration up/down, index validity/readiness, and readiness invariant. Install trigger functions through repository-compatible schema dump/load handling; Rails schema.rb alone does not dump arbitrary triggers.
- Readiness defaults off and stays off until coverage is verified, then candidate path may be enabled separately. The controller prechecks the marker; the query also checks it in the same statement snapshot and returns an internal NULL composite sentinel on disable, which the controller replaces with the original query (never cached or serialized). On failure/inconsistent coverage first disable the read path and use the original statement; maintain or stop sync only under the separate rollback plan. Re-enable only after reconciliation. Production index creation, capacity, replication lag, lock/statement timeouts, WAL, invalid index handling and rollback require explicit approval. Avoid changing the very large `statuses` table unless a separate decision is made.
- Final regression suite must use actual `AccountStatusesFeed` and controller permissions, tag/pinned/fetch/seek behavior, exact cursors and Link params; add differential tests with overlap, duplicates, shared card, URL/type/quote/owner transitions, late card, deletes and mixed versions. Profile/legacy API remains unchanged. Benchmark workload with actual permission distribution and real-sized card indexes; this PoC is not a production SLA or proof of write-load safety.

## Measured read alternatives (synthetic)

PostgreSQL 18.7; 1,000,000 generated statuses, five measured iterations after a warm-up, 40 rows max. `script/benchmark_account_gallery_candidates.sql` compares exact ordered ID arrays across all six methods in 13 cases (390 measured comparisons). All matched. The simplified permission predicate is not the full Rails relation. The comparison creates all experimental indexes in the same session, so even the baseline can use the extra eligible-card index. Time includes planning and PL/pgSQL execution overhead; this is not p95 or production.

| Case | status scan | owner on all associations | sidecar adaptive | stored status flag |
| --- | ---: | ---: | ---: | ---: |
| 100k, zero media, owner | 628.143 | 2.897 | 1.870 | 1.361 |
| 100k, all normal links | 857.685 | 75.869 | 1.861 | 1.352 |
| 100k, quote-only videos | 369.006 | 594.437 | 1.858 | 1.362 |
| 100k, HTTP-only videos | 859.831 | 78.610 | 1.858 | 1.365 |
| Only 14 old eligible videos | 662.648 | 41.010 | 2.015 | 1.476 |
| Dense owner | 7.549 | 42.092 | 2.650 | 1.570 |
| Dense anonymous | 6.191 | 42.803 | 5.385 | 1.685 |
| All candidate posts hidden | 15.177 | 91.749 | 19.374 | 2.141 |
| Bounded min_id | 7.437 | 4.567 | 2.481 | 1.527 |
| Small complete permitted set | 2.394 | 3.058 | 3.980 | 1.437 |

Units ms, median. The adaptive probe avoids the full candidate scan when all are hidden (direct sidecar 50.401 ms), but remains slightly slower than the old status scan in that case, and has planning overhead on small pages. Do not claim universal speedup. Global-video-first degenerated to 766.634 ms for zero owner when many instance-wide video candidates exist. The stored flag wins reads but requires updates to the large statuses table and both attachment and card lifecycle maintenance.

Synthetic size: 389,689 association rows, 6,367 qualifying distinct sidecar pairs (335,872 bytes heap + 540,672 bytes two indexes); owner-only index 15,745,024 bytes after association owner backfill. The source reverse index was 24,461,312 bytes *after* the synthetic owner update (includes possible bloat); the final sidecar also has a card/status reverse index, not included in the 876,544-byte PoC total. Status flag index 966,656 bytes, 23,387 positive-row status updates, excluding heap/WAL churn. These are not estimates for the live instance. The actual Rails-generated query is tested separately.

## Implementation operations (isolated only until approved)

1. Install schema/migrations with index checks; new reads remain off. Trigger DDL uses short lock/statement timeouts; each concurrent index is its own migration and needs separate load/lock monitoring. On interrupted build inspect `pg_index.indisvalid/indisready`; remove only the invalid index concurrently with separate approval before retry. Trigger DDL is a transactional short lock operation.
2. `bundle exec rake 'gallery_video_projection:run[backfill,200,1000,10]'` processes up to 1,000 bounded committed batches in a single process, sleeping 10 ms between batches; each batch covers at most one card and 200 pairs. Repeat until `backfill_complete=true`, **not** merely until a zero count. Then similarly `run[reconcile,200,1000,10]` until `reconcile_complete=true`. Single-batch tasks `backfill_batch[200]` and `reconcile_batch[200]` are also available. A shared card is chunked by status ID. `lock_timeout` / `statement_timeout` abort and roll back the batch, not the cursor only. Use throttling and monitor shared fan-out. No automatic background job is installed/enabled.
3. `gallery_video_projection:enable` checks both markers, 5 indexes and 11 triggers, and the exact bidirectional source/sidecar anti-join in one statement snapshot; only then enables reading. This validation can be expensive. Test on realistic data before authorizing. Disable and drain readers before changing synchronization, repair or dropping indexes. `gallery_video_projection:reset` resets checkpoints when off, then run both passes again; it does not delete source records. TRUNCATE of relevant tables invalidates readiness in the same transaction; maintenance must still disable and drain first. Do not write directly into sidecar outside isolated tests/approved repair.
4. Writer contract: PostgreSQL READ COMMITTED (other isolation levels on affected source mutations fail rather than silently miss candidates), immutable source status/card PKs, standard `public` schema, ordinary trigger execution. Bulk restore, `session_replication_role=replica`, disabling triggers, direct PK rewrite or exceptional migration must be maintenance operations with readiness disabled, reader drain, later re-sync/validation and explicit authorization. Rails repo's explicit repeatable-read users are read-only recommendation queries; this is not proof for external scripts. Advisory locks protect the missing-parent insertion race; large single-transaction bulk inserts need batching and capacity checks. DB role needs table DML and function EXECUTE; functions are SECURITY INVOKER with fixed search_path; no grant escalation. Check deployment role/schema cache/old-new compatibility explicitly.
5. Card/type/URL update, association changes and owner/quote edits can take locks. The code serializes by status and retains source recheck; deadlocks with arbitrary multi-row transactions are possible and rollback atomically. Test retries (particularly manual account merging and large shared card refresh) before activation. No production SLA/merge approval is implied by isolated success.

## Actual generated Rails query, isolated synthetic read test

`script/benchmark_account_gallery_query.rb` ran both actual `AccountStatusesFeed` scopes and `AccountGalleryPage#to_sql` against a million temporary status rows in a schema-loaded disposable DB. Public/owner scopes and cursors retained, full status rows retrieved. This is not an HTTP endpoint measurement; connection query time includes planning and result transfer, excludes rendering and the controller marker precheck. Still only synthetic distribution, no real user data. 12 cases × 2 methods × 5 measured iterations after warm-up, exact ordered IDs matched for every iteration.

| Case | #1094 before | candidate path |
| --- | ---: | ---: |
| 100k zero media, owner | 700.518 | 4.383 |
| 100k zero media, anonymous | 643.867 | 7.294 |
| 100k normal links only | 932.699 | 10.884 |
| 100k quote-only videos | 452.950 | 4.333 |
| 100k HTTP-only videos | 903.995 | 4.346 |
| Only 14 older videos | 730.477 | 5.892 |
| Dense owner | 22.893 | 11.883 |
| Dense anonymous | 14.316 | 14.632 |
| All candidates hidden | 21.966 | 27.791 |
| Historical max_id | 9.865 | 6.456 |
| Bounded min_id | 10.112 | 14.848 |
| Narrow anonymous | 9.578 | 14.905 |

Median ms. The 100k zero-hit history no longer drives the status scan, and link/quote/HTTP-only histories also avoid it. Some dense or narrow/public cases have additional planning/probe overhead. The all-hidden case is still slower than the old scan and must be monitored. No production latency SLA.

## Final isolated verification

- Ruby 4.0.10 / Rails 8.1 / PostgreSQL 18.7. 86 RSpec examples, zero failures, including legacy/opt-in before and after readiness, actual nullable marker sentinel, bounded permitted-ID switch, duplicate/quote/owner/card lifecycle, backfill/reconcile/reset and readiness/PK/TRUNCATE guards.
- `script/test_gallery_projection_concurrency.rb`: 13 PASS outputs; 11 explicit overlapping writer cases (wait confirmed with `pg_blocking_pids`), then exact final parity and readiness on/off. Covers duplicate removal, transfer and card deletion both directions, link promotion and association both directions, missing status/card restoration both directions, both missing parents repaired concurrently and backfill vs downgrade. Does not exhaust every possible multi-card/bulk deadlock; test retries and shared fan-out at scale.
- Fresh schema:load confirmed 11 triggers, 5 valid/ready indexes and no readiness row. Schema dump hook emits both existing ExternalBridge and new projection definitions. All four new migrations down to the original version and up again succeeded in a disposable database.
- Independent design and repeated static code review: conditional approval, prior correctness findings addressed. Separate production gate for schema/index load, actual role/isolation mix, lock contention, large card fan-out and old/new rollout remains mandatory.

## Write overhead and admission criteria

`script/benchmark_gallery_projection_writes.rb`, same isolated PostgreSQL 18.7, actual logged schema, 200 synthetic rows/associations per operation, 5 measured runs after warm-up, alternating enabled/disabled projection triggers inside rolled-back transactions. Source reverse indexes exist in both conditions; setup is not timed. WAL bytes are the isolated cluster WAL insert-LSN delta during each command (not the EXPLAIN root counter, which can miss trigger-issued SQL); checkpoint/FPI variation remains. This is not concurrent production throughput.

| Operation | Sync off ms | Sync on ms | WAL off bytes | WAL on bytes |
| --- | ---: | ---: | ---: | ---: |
| Regular status insertion | 10.180 | 18.431 | 175,712 | 168,616 |
| Normal link attachment | 1.350 | 7.809 | 44,472 | 48,792 |
| Video attachment | 1.342 | 25.160 | 43,864 | 127,448 |
| Normal link clear | 0.495 | 12.898 | 11,504 | 22,680 |
| Promote shared link card (200 refs) | 0.087 | 17.265 | 360 | 82,392 |

The per-200-row overhead matters, particularly the synchronous fan-out and additional row locks; the regular insert WAL decrease is run variation, not a claimed optimization. Avoid unbounded fan-out/PK repair/large single-transaction imports; evaluate real distributions, concurrent crawl and edit/delete/merge transactions, shared-card skew, backlog, lock waits, WAL, replication lag, memory and the new reverse index build. If unacceptable, redesign maintenance before merge or deployment. Backfill has no automatic activation. The bounded multi-batch Rake loop was exercised with reset -> backfill (5 pairs/5 commits) -> reconcile (5/5) -> full validation enable -> disable in the disposable database. All operations succeeded. No live Nightly or production database/service was modified.

**Admission gate before installing the triggers:** readiness=false only disables the read path; synchronous writer maintenance begins as soon as the trigger migration is applied. Evaluate production-like write latency, locks, fan-out, bulk imports, roles and WAL *before* authorizing the trigger migration, not only before readiness activation. The write comparison is between the migrated schema with projection synchronization triggers disabled/enabled, not between entire old/new schemas. WAL LSN delta is a cluster-wide approximation in the idle isolated cluster.
