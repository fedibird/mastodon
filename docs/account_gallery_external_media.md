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

The opt-in account gallery uses one read-only SQL statement. It reads the
current attachments and preview-card associations directly. There is no
projection, trigger, backfill, synchronization job, or readiness switch.
An earlier draft synchronized a separate table and could deadlock when
a shared card changed during bulk association cleanup.

- `AccountGalleryPage` walks one account in ID order. Its first window has
  the requested page size, so the newest 40 media posts can fill a 40-row
  page immediately. Subsequent windows contain at most 1,024 post IDs.
  Each step seeks strictly past the previous edge. An empty media result
  does not stop the walk. Exhaustion of the underlying IDs or filling the
  page stops it. There is no scan cap or client-visible continuation flag.
- Active and kept expired ranges are disjoint. Only the owner can scan the
  latter. Merge both in cursor order before advancing the edge. For anonymous
  reads, the active index also contains visibility. Use the full feed for
  signed-in visitors (mentions, follows, blocks) and tagged requests.
- For each window, look up attachments by account and status ID, and card
  associations by status ID. Resolve only referenced cards by primary key.
  If every linked post in a window is a quote, skip card resolution.
  Independently apply the complete account feed scope, exclude quote-only
  videos and select distinct IDs before counting a hit. A quote with a real
  attachment can still qualify. All reads use the same statement snapshot.
- A smaller `min_id` page is selected in ascending order and reversed at
  delivery. `max_id` remains strict and `min_id` takes precedence over
  `since_id`. Pinned, outbox fetch and existing attachment-only requests
  retain their separate acquisition paths.

The query has no switch at 256 or 257 visible posts. A sparse or empty history
can still require walking all the author's eligible ID ranges. The window size
bounds work per iteration only. No constant latency guarantee is implied.

### Reproduction

Use a disposable, schema-loaded PostgreSQL database named `gallery_*_test`.
Run `RAILS_ENV=test GALLERY_PLAN=1 bundle exec rails runner script/benchmark_account_gallery_query.rb`
with that database configured. The script uses temporary tables with synthetic
data and compares ordered IDs against the correlated EXISTS reference using
the same live card predicate. It alternates query order, discards a warm-up,
then reports medians and maxima for five iterations. Plans are optional.
The SQL timings include planning and row transfer, excluding HTTP, rendering
and client processing. The reference differs from the old attachment-only API.

### Schema and rollout

The only migration relative to the integration branch is the original
`20270102030000` partial index on `statuses(account_id, id DESC)` for
kept expired rows. The integration branch's active account index excludes
expired statuses. The initial design's extra candidate indexes and trigger
migrations are absent. This draft assumes those superseded migrations were
never applied to a persistent installation. Recreate disposable databases
that loaded the superseded draft before testing the new version.

The concurrent partial index build still scans the underlying statuses
table. Check storage, WAL, replica lag, long transactions and index validity
before rollout. For rollback, revert readers before removing the index
concurrently. No live rollout or database operation is authorized by this PR.
