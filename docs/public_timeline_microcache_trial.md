# 連合タイムラインの共有キャッシュ試験（隔離環境専用）

この試験では公開投稿40件と非公開投稿1件、テスト専用アカウントと read:statuses トークンを用意する。PostgreSQL・Redis・Railsの鍵・ドメインは専用にする。本番のセッションや鍵は使わない。PUBLIC_TIMELINE_MICROCACHE=true はこの試験用のPumaだけに設定する。

以下は独立した nginx 用の検証設定。APP_SOCKET と PROXY_SOCKET は権限0700の一時ディレクトリにある専用の Unix ソケットの絶対パスで置き換える。nginx の prefix も同じ一時ディレクトリにする。既存サーバーに読み込ませない。

```nginx
worker_processes 1;
pid nginx.pid;
error_log nginx-error.log warn;
events { worker_connections 64; }
http {
  access_log off;
  fastcgi_temp_path temp-fastcgi;
  uwsgi_temp_path temp-uwsgi;
  scgi_temp_path temp-scgi;
  client_body_temp_path temp-body;
  proxy_temp_path temp-proxy;
  proxy_cache_path cache levels=1:2 keys_zone=trial:1m inactive=1m max_size=16m;
  map "$request_method:$request_uri:$http_authorization:$http_cookie:$http_signature:$http_transfer_encoding:$http_content_length" $skip {
    default 1;
    "GET:/api/v1/timelines/public?limit=40:::::" 0;
  }
  map "$upstream_status:$upstream_http_cache_control" $reject_response {
    default 1;
    "200:max-age=4, public, must-revalidate" 0;
    "200:public, max-age=4, must-revalidate" 0;
  }
  upstream test_app { server unix:APP_SOCKET; }
  server {
    listen unix:PROXY_SOCKET;
    location = /api/v1/timelines/public {
      proxy_set_header Host stage-e.invalid;
      proxy_set_header X-Forwarded-Proto https;
      proxy_set_header X-Forwarded-For 127.0.0.1;
      proxy_pass http://test_app;
      proxy_cache trial;
      proxy_cache_bypass $skip;
      proxy_no_cache $skip $reject_response $upstream_http_set_cookie;
      proxy_cache_use_stale off;
      proxy_cache_background_update off;
      proxy_cache_lock on;
      proxy_cache_valid 200 4s;
      add_header X-Cached $upstream_cache_status always;
      proxy_hide_header Cache-Control;
      add_header Cache-Control "private, no-store" always;
      proxy_hide_header X-RateLimit-Limit;
      proxy_hide_header X-RateLimit-Remaining;
      proxy_hide_header X-RateLimit-Reset;
    }
    location / { return 404; }
  }
}
```

## 確認手順

1. 同じソケットから GET /api/v1/timelines/public?limit=40 を Accept-Language: ja で2回、en で2回取得する。両言語で独立に MISS、HIT となること。本文40件、Link があり、Set-Cookie と非公開投稿がないこと。
2. Cookie、認証トークン、Signature、追加のクエリを個別に付けて BYPASS を確認する。認証付きでは本人用フィールドがあり、再度匿名で取得した本文は最初の匿名応答と一致すること。無効なトークンによる匿名フォールバックにも本人用フィールドがないこと。
3. 5秒を超えてから再取得して EXPIRED、その直後に HIT となることを確認。隔離Pumaを停止し、5秒後に再度取得して 502 となり以前の投稿を返さないことを確認する。

## 制約

- nginx の秒単位の判定に余裕を持たせ、上流の有効期間は4秒とする。クライアント側の再保存は許可しない。
- 期限内の削除・モデレーション・設定変更は即時反映を保証できない。公開終了予定を持つ投稿を含むページは保存対象から外す。
- 既存の共通プロキシの stale 条件を流用しない。HIT はアプリ側のレート制限を通らないため、実運用の制限と計測は別途設計する。認証時のレート制限ヘッダーを含め、本番用の応答ヘッダー設計はこの試験の対象外。
