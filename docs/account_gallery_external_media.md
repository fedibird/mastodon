# Fullscreen account media retrieval — follow-up to #1092

Status: **draft**, 2027-01-02 JST. Base: `f226901617f425e6856ec465b030b49a3862bf73`.
This is a first, account-specific stage; it is not a change to every media-only API.

## Contract

`GET /api/v1/accounts/:id/statuses?only_media=true&include_external_media=true`
is an opt-in WebUI query. Without both flags the current behavior remains unchanged;
`include_external_media=false` also leaves the legacy behavior. Hidden video
previews fall back to attachment-only. The extra candidates are stored HTTPS
video preview cards on the target's non-quote posts; photos-only and link/rich
cards are not added as new candidates. No browser or server oEmbed fetch is
introduced. The existing serializer and #1092 gallery policy still decide
whether/how to display a card (including the URL, quote, sensitivity and filter
checks). A post with anomalous multiple preview cards may be a candidate without
a visible tile, since the existing serializer presents only its first card.

The old profile media tab keeps its attachment-only data and cursor. Fullscreen
account media uses a separate Redux key, the same filter context as account
posts and the mixed-media gallery used for the other fullscreen sources.
The UI continues to display photo cards for posts already selected by the
query, where its existing preferences allow them.

The permitted account scope, reply/boost exclusion, tag, personal visibility,
pin relation and fetch eligibility remain authoritative. The explicit target
account predicate also protects the extra branch of remote fetch from unrelated
candidate IDs. The outbox service still limits imported items before filtering;
no new fetch or waiting for a deferred link-card job is introduced. New flags
are preserved in Link headers, including max/min traversal. The profile HTML
and seek/membership requests retain their old contracts.

## Source inventory

| Source | Existing retrieval | This change |
| --- | --- | --- |
| Account posts / about / replies | Unfiltered permitted account feed and pinned statuses | Already displays fetched cards with #1092 |
| Fullscreen account media / tagged account media | Attachment-only REST account statuses + attachment-only selector | Opt-in + mixed gallery; separate paging key |
| Profile media tab / profile HTML | Legacy media attachment query | Intentionally unchanged |
| Home / limited / list | Redis feed scan/refill, optional ExternalBridge Compose/Query, media test against reblog original | Normal feeds already display cards; explicit attachment-only feeds unchanged |
| Public / domain / tag / group | PublicFeed / DomainPage / TagFeed / GroupFeed, joins/grouping, visibility/domain/mute/tag constraints | Normal feeds already display cards; explicit attachment-only feeds unchanged |
| Personal | Own personal feed, projection visibility predicate | Normal feed already displays cards; explicit attachment-only feed unchanged |
| Favourites / bookmarks | Owned collection, added-order or status-order cursor, compact import | Normal feeds already display cards; explicit attachment-only lists unchanged |
| Emoji reactions | Representative reaction ID, optional emoji identities, two order modes | Normal feed already displays cards; explicit attachment-only lists unchanged |
| Mix | Merge of source-specific adapters/cursors | No API/filter changes |

Next stage for the attachment-only variants: extend each source's membership
predicate explicitly (including the original of a boost only where the old
source did so). Keep both order modes and visibility/filter predicates, opt-in
keys and Link parameters. In particular, existing Streaming :media channels
and `updateTimeline` are attachment-based and late card updates do not establish
membership. An API-only switch would still miss streamed posts or pollute the
old Redux keys. Design and test stream membership/refill, late cards, disconnect
and reconnect, seek/reading bookmarks and domain-page locking together.
Do not replace the legacy attachment-only API globally or silently rewrite a
pinned column's explicit filter.

## Query and performance

The original JOIN + DISTINCT is kept for legacy requests. The new query uses
correlated EXISTS against the indexed attachment and card associations; OFFSET 0
prevents a plan that hashes all video cards globally. The owner may see expired
posts, unlike other viewers. The existing active account index excludes expired
rows, so the owner path applies filters, cursor and limit to each disjoint range
then uses UNION ALL and a final limit in one statement snapshot. The small
complementary partial index covers only kept expired statuses. Pinned and
outbox-fetch requests keep their existing bounded acquisition paths.

Reproduce in a disposable database with
`psql -X -v ON_ERROR_STOP=1 -f script/benchmark_account_gallery.sql`.
This uses synthetic 1,000,000 status rows, one 100,000-post author and one
100-post author, plus generated media/cards. PostgreSQL 18.7 isolated execution;
the benchmark SQL abstracts the actual permission predicate. Example elapsed
times (single run, not p95; not production):

| Case | Legacy | Initial OR EXISTS | Revised |
| --- | ---: | ---: | ---: |
| Dense active, limit 40 | 3.005 ms | 410.866 ms | 5.492 ms |
| Sparse owner, limit 40 | 0.209 ms | 608.060 ms | 3.099 ms |
| Dense owner, limit 40 | — | — | 5.386 ms |
| Dense owner, historical max_id | — | — | 5.829 ms |
| Dense owner, bounded min_id | — | — | 5.753 ms |

The separate zero-hit stress test (100,000 posts, no cards/attachments) scans
the full author range, 588.154 ms. This remains a performance gate: the
correlated condition no longer scans all instance posts/cards, but its cost
still scales with the target account's scanned history. No production SLA is
claimed. Do not interpret a faster synthetic plan as equivalent to the
legacy attachment-only query; the result sets differ. Before enabling in a
busy environment, assess zero/low-hit histories, cursor/plan distribution,
timeout and refill behavior, and consider a bounded candidate/eligibility
index maintained with card lifecycle if necessary.

## Migration / deployment gate

The migration creates and removes the complementary index concurrently,
without a table rewrite or backfill. PostgreSQL still scans the large statuses
table when building a partial index. Production approval must cover capacity
(index storage, WAL, replication lag, load), long-running transactions, lock and
statement timeouts, monitoring and recovery of a cancelled/invalid concurrent
index build. Check pg_index.indisvalid and indisready before enabling the new
path. Abort or reschedule if the operating criteria are not met. No database
change to Nightly's normal service or production is authorized by this draft.

A rollback must remove the UI/API expectation first, then remove the index
concurrently after verifying no other code depends on it. No merge/deployment
pending maintainer review.

## Candidate-driven follow-up (2027-01-02)

See [account gallery query candidates](account_gallery_query_candidates.md) for the
subsequent candidate-table implementation, worst-case comparison, write cost,
synchronization and rollout gates. The account scan and expired index described
above are retained as the readiness-off fallback. Enabling candidate reads
requires explicit backfill/reconciliation and validation; no deployment is authorized.
