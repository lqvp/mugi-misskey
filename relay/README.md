# Misskey → Devin リレー（Cloudflare Worker）

> Devin 版の参考資料です。記載の設定・コマンド・権限は現行運用にそのまま適用しません。[現行プレイブック](../social/CURRENT-PLAYBOOK.md)を参照してください。

Misskey のイベントを、数秒で Devin の Automation に届けるための Worker です。役割は 2 つあります。

## 1. Webhook の中継（`POST /`）

Misskey はシークレットを `X-Misskey-Hook-Secret` ヘッダーで送り、Devin の `webhook:incoming` は `X-Webhook-Secret` ヘッダーでしか受け付けません。Worker はヘッダー名を付け替えて、本文はそのまま `DEVIN_WEBHOOK_URL` に送ります。

- メンション・返信・引用は、Durable Object に保存した Webhook シークレットで先に認証します。Bot 自身と bot フラグの付いた送り主は除外します。
- 運用者と委任先は、`MISSKEY_PRIVILEGED_USERS` に登録したユーザー ID とホストの両方で判定します。それ以外の送り主には、保存済みの Misskey トークンで相互フォローを確認し、そのユーザーからの通知を日本時間の 0 時を基準に 1 日 10 件まで通します（`MISSKEY_RATE_LIMIT_EXEMPT_USERS` に登録した送り主は相互フォロー確認をそのまま行いつつ、日次上限の対象外とします）。上限はメンション・返信・引用で共通です。フォローされた通知とリアクションは数えません。毎分の Cron で過去の日のカウンターを削除します。
- 相互フォローでない相手や上限を超えた通知は、Devin に送らず `👀` も付けません。Misskey が再送しないよう HTTP 200 と理由を返します。関係の取得に失敗した場合は HTTP 503 を返します。
- Devin がメンション・返信・引用を 2xx で受け付けたら、保存済みのトークンでノートに `👀` を付けます。リアクションに失敗しても Webhook の結果は変えません。
- POST 以外、シークレットなし、JSON でない本文、64 KiB を超える本文、扱わないイベント種別、`server` が `MISSKEY_ORIGIN` と違うものは拒否します。
- Webhook の中継結果は、Workers Logs に `type`、`hookId`、Devin の応答コードとして記録します。

## 2. リアクションの監視（Durable Object `MisskeyStream`）

Misskey 本体は `reaction` を Webhook イベントの一覧に載せていますが、実際には送りません。そこで Durable Object が Bot アカウントの streaming `main` チャンネルに常時つなぎ、`notification` のうち `reaction` を Webhook と同じ形の JSON にして送ります。

- 送る形: `{server, hookId:"stream", userId, eventId, createdAt, type:"reaction", body:{user:{id,username,host,name,isBot}, reaction, note:{id,text,cw,userId,createdAt}}}`。[Webhook の Preflight](../automations/preflight/webhook_check.py) は `body.user` からリアクションした人を判定します。ノートの作者は判定に使いません。
- 切断中に逃した分は再接続のときと 30 秒ごとのアラームで `i/notifications`（`sinceId` は保存済みの `lastId`）からページングして取り直します。streaming と catch-up は Durable Object 内のキューで直列化し、`lastId` は Devin が 2xx を返したときだけ、単調増加する場合に進めます。
- 毎分の Cron が Durable Object の `/stream/tick` を内部で呼び、接続を保ちます。

`/stream/*` は `Authorization: Bearer <ADMIN_TOKEN>` が必須です。`ADMIN_TOKEN` は `npx wrangler secret put ADMIN_TOKEN` で設定し、`wrangler.toml` には書きません。

| エンドポイント | 内容 |
| --- | --- |
| `POST /stream/setup` | `{"token", "hookSecret"?, "sinceId"?}` を保存して接続する。トークンが `BOT_USERNAME` のものか確かめる。`hookSecret` を省くと `MISSKEY_WEBHOOK_ID` の Webhook から読む。`sinceId` を渡すと、その通知以降を送り直す |
| `GET /stream/status` | `connected`、`lastForward`、`lastCatchUp`、`version` など（秘密は出さない） |
| `GET /stream/tick` | Cron と同じ接続確認を手動で行う |

## デプロイ

1. `wrangler.toml` の `[vars]` を自分の値にする（[セットアップ手順](../docs/setup-with-devin.md)の手順 5）。`MISSKEY_PRIVILEGED_USERS` と `MISSKEY_RATE_LIMIT_EXEMPT_USERS` は任意で、例は `'{"owner-id":null,"delegated-id":"remote.example.com"}'`。ローカルアカウントのホストには `null` を指定します。
2. `npx wrangler deploy`
3. `npx wrangler secret put ADMIN_TOKEN`（secret の追加は即時デプロイされます）
4. 初回だけ `/stream/setup` を呼ぶ（手順 7）。

## つまずきどころ

- 外向きの WebSocket を持つ Durable Object は、再デプロイしても古いコードのまま動き続けます。そのため Worker は `X-Code-Version` を付けて Durable Object を呼び、Durable Object は自分の `CODE_VERSION` と違えば `state.abort()` で作り直されます。コードを変えたら `CODE_VERSION` を必ず上げてください。切り替えの瞬間に 1 回だけ 1101 エラーが出ます。
- `storage.get([...])` は Map を返します。分割代入すると undefined になり、Devin が `Invalid webhook secret` を返します。
- クラス名を変えるときは、migration を 2 段（新クラス追加 → 旧クラス削除）に分けます。

## テスト

```sh
node --test test/
```

`fetch` をモックして、ヘッダーの付け替え、相互フォロー、送信上限と日付の切り替え、`👀` を付ける条件、カーソルの進め方を確かめます。
