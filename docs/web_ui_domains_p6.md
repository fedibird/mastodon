# 追加 Web UI 入口の有効化と停止（P6）

[要件 #863](https://github.com/fedibird/mastodon/issues/863)・[設計](web_ui_domains_p0.md)・[認証と連合](web_ui_domains_p4.md)

## 起動設定

```dotenv
LOCAL_DOMAIN=example.org
WEB_UI_DOMAINS=one.example.org,two.example.org
WEB_UI_DOMAINS_ENABLED=false
```

候補一覧だけでは許可しない。Web、Sidekiq、Streaming の全プロセスに同じ設定を渡す。
`WEB_UI_DOMAINS_ENABLED` が小文字の `true` に完全一致するときだけ、検証済みの候補**すべて**を有効にする。ホストの段階追加は一覧を絞って行う。環境変数の変更はプロセスの再起動が必要。正規の識別子、WebAuthn RP ID、共有 URL、既存の別名は変えない。

- 公開時は HTTPS（443）を使い、実効 WEB_DOMAIN の子ホストを ASCII で列挙する。国際化ドメインは punycode で記述する。空リスト、重複、正規ホスト・既存別名・専用 Streaming ホストとの衝突は不可。Rails のみの候補登録に使えた Unicode 表記は有効化前に変換する。Rails と Node の公開サフィックス情報が異なる場合も、両方で起動できる名前だけを使う。
- LOCAL_DOMAIN が WEB_DOMAIN と異なるときも、親は WEB_DOMAIN。Streaming には既存の専用ホストを含む STREAMING_API_BASE_URL も渡す。追加入口の WS と SSE は同じ入口から中継する。Node が追加入口の転送情報を受ける直前のプロキシはループバック（127.0.0.1、::1、IPv4 mapped の 127.0.0.1）に限定。Rails は明示した TRUSTED_PROXY_IP、未設定なら Rack の判定を使う。公開サーバーで Node や Puma を直接外部に露出しない。
- 親ドメインに Cookie を設定できるホストがすべて管理下にあり、外部認証が必須でないことを確認する。候補を ALTERNATE_DOMAINS に入れない。通常の監視用 GET /health は入口認可の証拠にならない。

## 公開手順

1. edge で新規入口の全経路を遮断したまま [P4](web_ui_domains_p4.md) の移行・レプリカ・権限を確認する。旧版でトークンを受理できるプロセスを残さない。既存接続の自然終了を待つ。無効時の正規入口、別名、専用 Streaming を基準として記録する。
2. TLS、SNI と Host の照合、許可外ホストの拒否を確認する。Web・API・WS/SSE の各上流で Host と X-Forwarded-Proto をサーバー側で設定し、外からの Forwarded、X-Forwarded-Host、X-Forwarded-Port、X-Forwarded-SSL を引き継がない。追加入口の動的応答は CDN とリバースプロキシ双方で共有キャッシュの読書きを止める。静的配信もホストをキーに含め、既存キャッシュ・HTML 改変・自動挿入スクリプトを点検する。
3. 入口を検証者に制限して起動設定を有効にする。Web の Host 許可、追加入口の private, no-store、認証 Cookie、セッション束縛、異なる入口のトークン拒否、Push、WebAuthn、既存 PWA 移行を確認。正規入口と追加入口での同時ログイン、WS/SSE 失効と再接続、添付・ページ送り、選択外への自動通信、正規 URL と実際の署名付き連合を [受入条件](web_ui_domains_p0.md) と照合。トークンや Cookie、投稿本文を証跡に含めない。
4. 遮断・失効・復旧を演習し、管理者の公開判断後に対象ホストだけ制限を解除する。入口別の 4xx/5xx、認証、配信遅延、既存接続への影響を確認する。

## 停止と切り戻し

まず edge で対象の全経路を閉じ、発行・新規接続を止めて処理中の要求を排出する。対象発行元のセッション・Push・トークンを失効し、孤立した束縛トークンの有無を確認する。既存 WS/SSE の切断、再接続拒否、他入口の継続を確認する。対象候補を全プロセスで外し、候補がなくなる場合は同時にスイッチを無効にする。旧コードに戻すときは **全入口** の束縛トークンを失効し接続を排出してから戻す。追加列は残す。アプリ設定だけでは静的経路や既存接続を停止できない。
