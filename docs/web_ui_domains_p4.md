# WEB_UI_DOMAINS P4 認証と連合

[#863](https://github.com/fedibird/mastodon/issues/863) の [設計](web_ui_domains_p0.md) に従い、公開ゲートを閉じたまま段階的に実装する。

## P4a トークンの発行と受理

発行元の正本は session_activations.issued_origin。追加入口で作るトークンは oauth_access_tokens.requires_session を true にし、refresh を発行しない。セッションを通常どおり破棄するとトークンも消え、既存の失効通知で接続を終了する。セッション行だけが消えた場合も、印が残るため新規認証と再認証で拒否する。既存の OAuth、正規入口、従来の Push 用トークンの印は NULL のまま。

Rails は認証を使う前に、追加入口、所有者、トークンの有効性とセッションの対応を確認する。OAuth の再利用候補から束縛トークンを除く。Streaming は初回と購読の再認証で同じ判定を行う。検証用の開いた判定にはサーバー側の候補一覧、従来の許可一覧、信頼するプロキシのアドレスを明示して渡す。運用時は候補を設定しても閉じたままとする。

## 配備と切り戻しの前提

1. Web、Sidekiq、Streaming の切替前に 20261221060000 を適用する。両列とも NULL 可、既定値と一括更新なし。2テーブルの短時間の排他ロックが必要で、待ち時間を各3秒に制限する。ロック待ちとレプリカ反映を確認する。
2. Streaming の DB ロールがトークンの新列と session_activations の access_token_id、user_id、issued_origin を読めることを確認する。旧コードへの切り戻しでも列を残す。発行開始には全経路で新コードが必要。
3. 閉鎖時は edge とアプリで対象入口の発行と新規接続を止める。処理中の要求を流し切り、対象のセッションと Push、トークンを失効する。印付きの孤立トークンも確認し、旧コードに戻す前には全入口の印付きトークンを失効する。既存の WS と SSE の切断と再接続拒否を確認してから旧コードへ戻す。

## P4b セッションと連合の検証

本番は Gate.current が閉じたまま。テストで明示して開いた場合のみ、Cookies の手前で Host、プロキシ、ポートと HTTPS を検証する。クライアントの HTTP ヘッダーでゲートを開けない。

- 追加入口は __Host-mastodon_session と __Host-session_id を Secure、HttpOnly、Path=/、Domain なしで発行する。CookieStore は固定の2インスタンスを使い、入口ごとにリクエスト内で署名と暗号化の用途を分ける。旧 Cookie、auth_id、remember の復元を行わない。旧入口では旧名を保つ。重複した認証 Cookie は公開モードで拒否する。
- ログイン、復元、初期状態、Push、ログアウトは認証したユーザーの activation を照合する。別入口の Cookie をコピーしてもセッションを復元できない。Api::Web は Cookie のセッションを使い、Bearer があれば同じトークンを要求する。他の REST は追加入口で Cookie による認証を行わない。
- Cookie に依存する変更操作は Origin の完全一致、Origin が無ければ Referer の同一 Origin を要求する。従来のフォームの CSRF 検査も残す。追加入口の応答には private, no-store を指定する。edge でも認証付きリクエストと Set-Cookie のある応答を共有キャッシュから除く必要がある。
- WebAuthn は正規 RP ID を保ち、呼び出した入口の Origin だけを許可する。追加入口のチャレンジは Redis に120秒だけ保持する。利用者、用途、入口、ログイン試行またはセッションを分け、保存した最新の nonce が一致する場合だけ原子的に消費する。Redis が使えない場合は失敗する。正規入口のチャレンジ形式を維持する。
- 連合の公開情報と Actor/Object の JSON は追加入口で 406 と正規リンクを返す。inbox への POST は 404 とする。HTML、REST、manifest は別扱い。外部認証は追加入口で開始せず、正規入口への明示リンクを使う。

公開前には管理下の各サブドメイン、TLS、転送ヘッダー、ホスト別キャッシュ、各アプリと Streaming の許可リストの一致を確認する。実端末で既存の認証器と新規登録を確認し、障害時の失効・切り戻しを検証する。テストの Gate.open_for_test を運用のスイッチに使わない。
