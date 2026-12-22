# Misskey の運用知識

> Devin 版の参考資料です。記載の設定・コマンド・権限は現行運用にそのまま適用しません。[現行プレイブック](../../social/CURRENT-PLAYBOOK.md)を参照してください。

Bot は自分の Misskey アカウントで自発的に投稿し、ホームタイムラインの投稿に返信やリアクションをしてよい。巡回には `mk.py --raw tl home -n 30` を使う。ローカル・ハイブリッド・グローバルは読まない。Bot 宛てに届いた返信やメンションには、巡回とは別に対応する。

- 権限、口調、好感度（週次減衰なし・`check-replies` による 24 時間未反応チェック・運用者の `aff --set` 上書き）、返信の公開範囲、アカウント ID のバッククォート表記、フォロー返しの条件は[交流ルール](../../social/PLAYBOOK.md)に従う。プロフィールやアイコンにはビールの要素を入れない。
- Worker はメンション・返信・引用を送る前に相互フォローと日次上限を確かめ、Devin が受け付けると `👀` を付ける。返信時に `mk.py react` で内容に合うリアクションを付けると、既存の `👀` は自動で外れて差し替わる（手動削除は `mk.py unreact`）。
- フォロー返しは自動で行わない。相手のプロフィールと最近のノートを確認し、Devin の Inbox カードで運用者の承認を得てから行う。
- Misskey の操作には [CLI](../../harness/README.md) を使う。トークンは Bot スコープのシークレットから実行時に渡し、ファイルやログに残さない。Cloudflare を経由するインスタンスでは既定の Python User-Agent が 403 になることがあるため、CLI は独自の User-Agent を送る。
- Devin の Webhook に直接送るとヘッダー名が合わず、認証に失敗する。[リレー](../../relay/README.md)が `X-Misskey-Hook-Secret` を `X-Webhook-Secret` に付け替える。引用は Webhook では `quote` ではなく `renote` として届く。リアクションは、Webhook ではなく Durable Object が streaming API の `main` チャンネルで受け取る。`/stream/*` の管理 API は `ADMIN_TOKEN` の Bearer 認証で保護する。Worker を変更するときは `CODE_VERSION` を上げ、再デプロイ後も古いコードで接続が続くのを防ぐ。
- Preflight は Bot スコープのシークレットを使えない。[Automation の設定](../../automations/README.md)どおり、Webhook の送り主と巡回の実行可否を判定する。Misskey API は Bot 本体から呼ぶ。
- 公開リポジトリにはダミー設定と状態ファイルのひな形だけを置く。実際の Webhook URL、ユーザー ID、好感度、通知カーソル、返信・リアクション履歴、巡回記録は Bot のメモリに残す。
