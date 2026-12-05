# compact REST 独立ベンチマーク

測定専用です。compact が速いことは前提にしません。通常リクエスト、API の既定、WebUI の既定クエリ、レート制限、DB schema / index は変えません。この文書の数値例はスキーマ説明であり、測定値ではありません。測定値は明示実行の出力だけを使います。

基準コミットは実行開始時の `HEAD` です。出力 JSON の `baseline_sha`、`ruby`、`rails`、`rails_env` を記録します。Node とブラウザの版は WebUI 手順の実行時に別記します。

## サーバ

テスト環境だけで動きます。合成したローカル投稿を savepoint（`requires_new`）に入れ、終了時にそこまでロールバックします。外側のトランザクションには参加して残しません。Sidekiq は実行しません。拒否時は Sidekiq のモードを変えません。後始末が失敗してもモードは戻し、失敗は成功にしません。ホームとリストへの投入は `FeedManager` の直接挿入です。配信ワーカーのコストは含みません。Redis は全消ししません。消すキーは、この実行が作った feed ID の完全一致と、その ID の後ろに `:` が付く付随キーだけです。添付は専用の一時ディレクトリに書き、終了時に設定を戻してそのディレクトリだけ消します。

```sh
RAILS_ENV=test bundle exec rails runner script/compact_rest_benchmark.rb
```

前提は専用のテスト資源です。`RAILS_ENV=test`、データベース名は `mastodon_test` のように `_test` で終わるテスト用の名前、接続先は空か localhost です。Redis は実クライアントの namespace が `mastodon_test` で始まり、接続先が localhost か実在するローカルソケットであること。namespace をクライアントから読めない実行は拒否します。ストレージは filesystem で、添付は実行ごとの一時ディレクトリです。production や development のデータベース名では動きません。

`PAIRS` は 1 から 40、初期値 20 です。`WARMUP` は 0 から 5、初期値 2 で、集計から除外します。`CASES` はカンマ区切りです。未指定時は次の代表ケースです。

| ケース | 内容 |
| --- | --- |
| `home_empty` | 0 件、limit 20 |
| `home_one` | 1 件 |
| `home_quote_pair` | 引用先と引用が同一ページ |
| `home_20_low_overlap` | 投稿者 20 人、20 件 |
| `home_20_high_overlap` | 投稿者 2 人、20 件 |
| `home_40_reblogs` | 5 件の原投稿に対するブースト 40 件。閲覧者のブースト集約はオフ |
| `home_quotes_in_page` | 同一ページ内の引用 4 組 |
| `home_rich` | 本文、投票、カスタム絵文字、キーワードフィルタ、添付の混在 |
| `home_only_media` | 添付あり 5 件と本文のみ 5 件。`only_media` |
| `home_page_max_id` | 40 件のうち 2 ページ目。`max_id` は出力しない |
| `list_full_page` | リスト 20 件 |
| `home_since_20_empty` | 保持 20 件に対する `since_id`。新しい投稿 0 件。head の 0 件とは別 |
| `home_since_20_one` | 保持 20 件に対する `since_id`。新しい投稿 1 件 |
| `home_since_40_empty` | 保持 40 件に対する `since_id`。新しい投稿 0 件 |
| `home_since_40_one` | 保持 40 件に対する `since_id`。新しい投稿 1 件 |

キャッシュを flush せず fixture 作成時に feed を読むため、cold は未測定です。HTTP の最初の AB と BA は `first_pass`（cache uncontrolled）として warm に混ぜません。serializer は HTTP の測定が終わった後に別枠で測ります。p95 は n=20 でも参考値です。出力の `p95_note` は常に `reference_only` です。中央値の差と paired 差分は別の欄です。429 は失敗として記録し、以降の計測を止めます。206、200 以外、JSON 不正、primary id 列の不一致は成功標本に混ぜません。閾値は CI に固定しません。

層は分けます。

- `serializer`: feed の読み出しと preload の後。`StatusSerializer` または `CompactStatusesSerializer` と、コントローラと同じ presenter 構築。生成回数のフックは差替え前に継承状態を保存し、計測中も `NestedQuoteSerializer.new` は自分のクラスを返し、解除後は継承された `new` に戻します。
- `http_timeline`: 認証済みの in-process GET。feed 読み出しを含む。
- `http_relationships`: ネスト形式の応答から、WebUI の `fetchRelationshipsFromStatuses` と同じアカウント ID で `/api/v1/accounts/relationships` を 1 回。ID が無いときはリクエストしない。
- `timeline_plus_relationship_get`: 上の 2 つの wall を足し、compact の timeline wall を引いたペア差。1 本の通信の waterfall ではありません。
- `rack_deflater`: タイミング表の外。`Accept-Encoding: gzip` の別リクエスト。

指標:

| キー | 意味 |
| --- | --- |
| `wall_ms` | `CLOCK_MONOTONIC`。CPU 時間ではない |
| `process_cpu_ms` | この Ruby プロセスの `CLOCK_PROCESS_CPUTIME_ID`。Postgres と Redis の CPU は含まない |
| `allocations` | `GC.stat(:total_allocated_objects)` の差 |
| `gc_count_delta` | GC 回数の差。`gc_time_ms` は測らない |
| `sql_count` | `sql.active_record`。`SCHEMA` とトランザクション制御は除く。キャッシュヒットは 1 回だけ数え、`sql_cached_count` にも分ける |
| `redis_command_count` | `Redis::Client#process` のコマンド数。probe を入れられないときは null であり 0 ではない |
| `db_runtime_ms` / `view_runtime_ms` | `process_action` が 1 回のときだけ。wall に足さない。複数回なら null |
| `raw_bytes` | JSON のバイト数 |
| `gzip_bytes` | その文字列の `Zlib.gzip`。計測区間の後に計算する。HTTP フレーム長ではない |
| `paired_nested_minus_compact` | 正なら、そのペアではネストの方が大きい |

出力は `tmp/compact_rest_benchmark/result-<pid>.json` と標準出力の要約です。本文、トークン、アカウント ID、生の URL は出しません。

このリポジトリのテスト実行では次を測れません。`http_client_ttfb_ms`、`http_client_wall_ms`、nginx の転送バイト、ブラウザの React commit / GC / peak memory、Postgres と Redis プロセスの CPU、`gc_time_ms`。テストの cache store は memory store であり、本番の Redis cache ではありません。in-process HTTP にネットワーク RTT はありません。

### 運営者の HTTP クライアント測定

本番や nightly へこのスクリプトから自動送信はしません。運営者が明示して行う場合だけ、次を守ります。

- 直列。並行にしない。
- 1 実行の GET は 8 回以内。429、206、200 以外で止める。
- トークン、生 URL、応答本文、アカウント ID をログに残さない。
- TTFB は `curl -s -o /dev/null -w 'ttfb_s=%{time_starttransfer} wall_s=%{time_total} code=%{http_code}\n'` のように転送時間と status だけを見る。
- compact の有無、limit、ページを揃え、warmup を別にし、AB と BA を交互にする。
- 通常形式の比較に relationships GET を含める表と、タイムラインだけの表を両方残す。

## WebUI

既定の `expandTimeline` は `compact=true` を付けます。配列応答はフォールバックです。履歴再照合は、挿入された行だけを `importFetchedStatuses` し、`fetchRelationshipsFromStatuses` は呼びません。#882 の前の基準はここです。#882 の後は同じ関数を同じ fixture で再実行します。

```sh
yarn jest app/javascript/mastodon/performance/__tests__/compact_rest_benchmark-test.js app/javascript/mastodon/performance/__tests__/compact_rest_benchmark_report-test.js --runInBand
COMPACT_REST_WEBUI_REPORT=1 yarn jest app/javascript/mastodon/performance/__tests__/compact_rest_benchmark_report-test.js --runInBand
```

2 番目のコマンドは `tmp/compact_rest_benchmark/webui-report.json` に書きます。`COMPACT_REST_WEBUI_PAIRS`（初期 8、上限 40）と `COMPACT_REST_WEBUI_WARMUP`（初期 1、上限 5）で反復します。cold は毎回空の state、warm は同じ事前取り込み state から開始し、各 phase で AB と BA を交互に取り、n / 中央値 / 範囲 / p95 / paired を残します。`async_elapsed_ms` は mock 待ちと応答ハンドラの処理を含む経過であり、純粋な待ち時間ではありません。`followup_thunk_ms` は reducer を除いた thunk の CPU です。expand の JSON.parse は mock がオブジェクトを返すため未測定です。この計測はページ全体の fixture であり、Rails の `since_id` 差分 GET とは別です。#882 の実履歴経路とブラウザの切替は未測定です。

Jest は実 importer、normalizer、reducer を呼びます。数えるものは次です。

- `JSON.parse` の時間。import の時間には足さない。`phases_sum_ms` は import と reducer の和であり、parse を含みません。
- `normalizeStatus` と `normalizeAccount` の呼び出し回数。
- `STATUSES_IMPORT` などの action 回数。
- compact の relationships GET は 0。ネストの cold は未保持 ID への 1 GET。warm は 0。重複投稿者は ID を 1 回だけ送る。
- 履歴の挿入 0 / 1 / 複数。追加の relationships GET は 0。
- `filterMatches.baseline` があるときの `/api/v2/filters`。
- 同じ `updated_at` と本文の再 import で translation が残ること。
- primary だけが timeline items に入ること。参照先は status state に入る。引用は `quote_id` で解決する。
- 関係の比較対象は following、delivery_following、showing_reblogs、notifying、notifying_reblogs、followed_by、blocking、blocked_by、muting、muting_notifications、requested、requested_by、domain_blocking、endorsed、subscribing です。note と languages は見ていません。compact にだけ許す ID はブーストした投稿者です。

`runtime` は `not_a_browser_profile` です。Jest のミリ秒をブラウザ実測と呼ばないでください。React commit、GC、peak memory は Jest では未測定です。

### ブラウザの Performance 手順

開発用の WebUI を開いて Performance を記録すると、通常の expand は `compact=true` の応答だけです。同じ fixture のネスト応答と compact 応答をブラウザで切り替える手順は、production の既定動作を変えないために用意していません。その比較は未測定です。ブラウザで取れるのは、既定の compact expand の React commit、GC、heap です。Jest の時間や mock の待ち時間は実通信でもブラウザ実測でもありません。

1. 開発者ツールの Performance で、ホームを再読み込みする区間を記録する。
2. Main の React commit と Network の waiting を足さない。
3. Memory で timeline を開く前後の heap snapshot を比較する。
4. 形式の比較値は `yarn jest app/javascript/mastodon/performance/__tests__/compact_rest_benchmark_report-test.js --runInBand` の simulated import と、実 `expandTimeline`（リクエストは常に compact、応答 shape は mock）を分ける。履歴の 0 挿入は simulated history で、#882 の前後も同じ fixture 関数 `pageFixture` を使える。

## 形の差

比較器は本文・CW・公開範囲・自分の操作状態・投票の id と選択肢と multiple・添付の id と type と description・フィルタ・絵文字の shortcode・リアクションの name と count・引用 ID・ブースト ID・account の対応を揃えて見ます。これは比較したフィールドの一致であり、JSON 全体の完全等価ではありません。poll の票数・voted・own_votes、media と emoji の URL、リアクションの me と account id、account note、preview card、application は未比較です。次は形の差として分け、内容の不一致にはしません。

- 通常は配列、compact は `statuses` / `referenced_statuses` / `accounts` / `relationships` です。
- compact の `account` / `reblog` / `quote` は空でない ID 文字列か、正当な nil / 省略です。`{id: ...}` のような Hash は ID が同じでも等価にしません。`quote` の埋め込みと `quote_id` は別々に見ます。`quote_id` は空でない文字列どうしの一致で、欠落や `false` は埋め込み ID では埋めません。NestedQuoteSerializer が次の引用を null にし `quote_id` だけ残す二段目は、compact の参照行が `quote` にその ID を持っていても同梱しない契約なので、それだけでは非等価にしません。片側だけ `quote` キーが無いこと、および非引用で片側が `nil` でもう片側がキー自体を欠くことは不一致です。両側が `nil` の場合と、両側がキーを欠く場合は一致です。公式クライアントかどうかは片側の形からは推測しません。引用がある行で両側の `quote_id` が欠けるのも不一致です。その ID が primary やブースト先としても現れる場合は full 比較し、必要な参照の欠落や `quote_id` の矛盾は免除しません。
- タイムライン応答の `RelationshipSerializer` は compact だけがソースアカウントごとに作ります。通常形式の追加関係は、WebUI の `fetchRelationshipsFromStatuses` と同じ ID 抽出で別 GET します。ブーストでは元投稿のアカウントを見に行き、ブーストしたアカウントは含めません。compact の relationships はそのブーストしたアカウントも含みます。重なる ID は `following` `delivery_following` `showing_reblogs` `notifying` `notifying_reblogs` `followed_by` `blocking` `blocked_by` `muting` `muting_notifications` `requested` `requested_by` `domain_blocking` `endorsed` と `account_subscribing` を、キーの存在と型まで見て比較します。`account_subscribing` は両側とも Hash です。`{}` は有効で、`false` 同士は不一致です。`note` と `languages` は未比較です。WebUI は `account_subscribing` を reducer で `subscribing` にします。
- 小さい JSON では `gzip_bytes` が `raw_bytes` より大きくなることがあります。Rack::Deflater の本体長とも別です。
- 通常形式が同じ元投稿をブーストの数だけ埋め込むのは、参照先 ID の集合が同じなら非等価ではありません。埋め込み回数は `nested_embed_count`、compact の参照行の重複は `compact_duplicate_referenced_rows` です。compact の重複行は非等価です。

## ログ集計

このリポジトリに `api_timing.log` を書く処理はありません。本番 Rails は lograge の key=value で、`config.log_tags` の request id が同じ行に付きます。既定で残るのは method、path、controller、action、status、duration、view、db です。allocations、転送バイト、SQL 本数、Redis、取得件数、UA、ユーザー ID は既定ログにありません。観測集計は対照実験ではありません。取得件数と負荷の違いが交絡します。

`LogSummary` は home と list だけを残し、list の ID、`max_id` / `since_id` / `min_id` の値、IP、本文を捨てます。残すクエリは compact、limit、only_media と、カーソルの種類だけです。

運営者が別ファイルを渡したときだけ、同じ request id が rails 側と sidecar 側に一つずつあり、status、only_media、compact、limit、cursor が矛盾しない場合に結合します。cursor は `none`、`unknown`、`absent`、または `max_id` / `min_id` / `since_id` の順に並べた組み合わせだけです。不正な sidecar 行を落とす前に request id の重複を数え、重複した ID は有効行が残っていても結合しません。hour は `YYYY-MM-DDTHH` だけです。それ以外、重複、status や only_media の矛盾は結合せず、任意の文字列は出力しません。query が無い rails 行は compact、limit、only_media、cursor をいったん `unknown` にします。有効で一意な sidecar にその項目の値があれば、`apply_sidecar` がその値で `unknown` を補完します。sidecar にその項目が無い、または値が `unknown` のときは `unknown` のままです。`absent` は、sidecar が `absent` と書いた場合と、query を読めてそのキーだけが無い場合です。`matched` は一意で矛盾なく結合した組の件数です。`unmatched_sidecar` は rails 行に結び付かない sidecar 行の件数で、sidecar が無い rails 行は含めません。`contradiction` は status などの既知の値が食い違う組です。`duplicate_request_id` は request id が重なった sidecar です。`invalid_sidecar` は形式が不正で落とす行です。`coverage` は request id がある rails 行を分母にした結合割合で、`unmatched_sidecar` とは別です。

```ruby
require Rails.root.join('lib/compact_rest_benchmark')
rails_log = File.read('tmp/redacted-rails.log')
sidecar = File.exist?('tmp/redacted-sidecar.log') ? File.read('tmp/redacted-sidecar.log') : nil
puts JSON.generate(CompactRestBenchmark::LogSummary.parse(rails_log, sidecar))
```

サンプル行での parser 検証は `spec/lib/compact_rest_benchmark_spec.rb` です。実ログをリポジトリに置かないでください。
