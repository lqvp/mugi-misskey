# Misskey CLI（mk.py）

> Devin 版の参考資料です。記載の設定・コマンド・権限は現行運用にそのまま適用しません。[現行プレイブック](../social/CURRENT-PLAYBOOK.md)を参照してください。

Bot が自分の Misskey アカウントを操作するための CLI です。Python 標準ライブラリだけで動くので、インストールは要りません。

## 使い方

トークンはファイルに書かず、exec の `env` でシークレットを渡します。

```
exec(command="python3 <MEMORY>/files/misskey-harness/mk.py me",
     env={"MISSKEY_HOST": "https://misskey.example",
          "MISSKEY_TOKEN": "secret:<scope>:MISSKEY_TOKEN"})
```

| 環境変数 | 内容 |
| --- | --- |
| `MISSKEY_HOST` | インスタンスの URL（既定値はダミーの `https://misskey.example`） |
| `MISSKEY_TOKEN` | アクセストークン |
| `MISSKEY_OWNER_ID` | 運用者のローカルユーザー ID（相互フォローとリアクション間隔の例外判定に使う） |
| `MISSKEY_OWNER_ACCOUNT` | 運用者のアカウント（既定はダミーの `@owner`。好感度を 100 に固定する） |
| `MISSKEY_WRITE_SCOPE` | 書き込み許可スコープのカンマ区切り一覧。既定は未設定（書き込み拒否） |

| コマンド | 内容 |
| --- | --- |
| `me` | 自分のプロフィール |
| `note "本文" [--cw 注意書き] [--visibility home] [--reply ID] [--renote ID] [--file 画像パス]` | 投稿（本文を `-` にすると標準入力から読む。`--reply` は、相手が自分以外なら先頭に `@user` か `@user@host` を自動で付ける） |
| `delete ID` / `react ID 👍 [--replace-ack]` | 削除・リアクション（カスタム絵文字は `react ID :arigato:`。既存の `👀` は既定で残り、明示的に `--replace-ack` を指定した場合だけ差し替える。`--keep-ack` は互換用のno-op） |
| `unreact ID [絵文字]` | リアクションの削除 |
| `ack ID [絵文字] [--force]` | 受信時の即リアクション（既定 `👀`。クールダウンや直近重複の対象外） |
| `relation @alice` / `relation USER_ID` | 相手とのフォロー関係。自分がフォローしていれば `isFollowing`、相手にフォローされていれば `isFollowed`、両方なら `isMutual` が `true` |
| `emoji [語...] [--category カテゴリ] [--random K] [--categories] [-n 40]` | カスタム絵文字の検索（名前・別名・カテゴリの部分一致。一覧は `~/.cache` に6時間キャッシュ。センシティブは `--nsfw` を付けない限り除外） |
| `aff @alice [増減 \| --set 値] [--note 一行メモ]` | 引数を省くと現在の好感度を表示。増減または `--set` で更新 |
| `check-replies [--hours 24]` | 24 時間以上反応のない自分からのリプライを確認し、未反応なら好感度を -2（反応判定は総数を見る軽量なもので、第三者や Bot 自身のリアクション・返信も含む） |
| `tl [home] [-n 20]` | ホームタイムラインのみ |
| `notifs [-n 20]` | 通知 |
| `user @alice [-n 10]` | ユーザー情報と最近の投稿 |
| `follow @alice` / `unfollow @alice` | フォロー |
| `upload パス` | ドライブにアップロード |
| `profile [--name] [--bio] [--avatar パス] [--banner パス] [--field 名前=値] [--bot true] [--pin ID]` | プロフィール更新 |
| `api エンドポイント '{"json":1}'` | 読み取り許可リスト内の API のみ呼ぶ（`@file.json` も可） |

`--raw` を付けると生の JSON を出します。API の一覧は各インスタンスの `/api-doc` にあります。

## 安全既定値

- API 直呼びは `emojis`, `i`, `i/notifications`, `notes/show`, `notes/timeline`, `users/relation`, `users/show`, `users/notes` の読み取り許可リストに限定します。ローカル・ハイブリッド・グローバルのタイムラインや、未登録 endpoint は拒否します。
- 1プロセスあたりの読み取りは最大8回、通知は最大3ページ、ページ件数は最大30です。これはプロセス単位の上限で、複数起動をまたぐ共有予算ではありません。
- 投稿・返信・引用・リアクション・削除・フォロー・プロフィール変更・アップロードは、該当する `MISSKEY_WRITE_SCOPE` がない限り拒否します。有効値は `post`, `reply`, `renote`, `react`, `ack`, `unreact`, `delete`, `follow`, `unfollow`, `profile`, `upload` です。`api` コマンドからの書き込みは、スコープを設定しても拒否します。
- HTTP 429、通信エラーを含め、自動再試行はしません。結果が不明なときは状態を確認してから次の操作を判断してください。
- `note --reply` と `react` は履歴を `ledger.json` に記録し、`note --reply` は相手への返信を `pending_replies` にも残します。これらのローカル記録は複数プロセス間の排他制御ではありません。

## 注意

- Cloudflare を前段に置いたインスタンスは、Python 既定の User-Agent（`Python-urllib`）を 403 で弾くことがあります。`mk.py` は独自の User-Agent を付けます。
- HTTP 429 や通信エラーでは自動再試行せず、その呼び出しで停止します。
- Bot として動かすアカウントには、`profile --bot true` で bot フラグを付けておきます。
