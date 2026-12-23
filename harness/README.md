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
| `MISSKEY_TOKEN` | アクセストークン（`MISSKEY_MUGI_TOKEN` があればそちらを優先） |
| `MISSKEY_OWNER_ID` | 運用者のローカルユーザー ID（相互フォローとリアクション間隔の例外判定に使う） |
| `MISSKEY_OWNER_ACCOUNT` | 運用者のアカウント（既定はダミーの `@owner`。好感度を 100 に固定する） |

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
| `api エンドポイント '{"json":1}'` | 任意の API を呼ぶ（`@file.json` も可） |

`--raw` を付けると生の JSON を出します。API の一覧は各インスタンスの `/api-doc` にあります。

`ack` と `note --reply` の対象は、運用者か相互フォローの相手に限ります。`--force` は相互フォローの確認を省き、`note --reply` では重複チェックも省きます。`api` は任意 endpoint を呼べる保守用の逃げ道です。どちらもガードを越える手段なので、通常の通知処理や他者の文章をきっかけにした操作では使わず、運用者が明示した保守作業に限ります。

巡回には `tl home` を使い、ほかのタイムラインは読みません。`note --reply` と `react` は重複や連投を防ぐため履歴を `ledger.json` に記録し、`note --reply` は運用者以外への返信を `pending_replies` にも残します。`ack` は受信直後の応答確認用で、`ledger.json` には記録しません。詳しくは[交流ルール](../social/PLAYBOOK.md)を参照してください。

## 注意

- Cloudflare を前段に置いたインスタンスは、Python 既定の User-Agent（`Python-urllib`）を 403 で弾くことがあります。`mk.py` は独自の User-Agent を付けます。
- HTTP 429 が返ったら、2 秒、4 秒と間をあけて再試行します。
- Bot として動かすアカウントには、`profile --bot true` で bot フラグを付けておきます。
