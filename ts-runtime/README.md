# mugi TypeScript runtime

2026-12-25 に、Python の `runtime/` を TypeScript へ移植した本番ランタイムです。Node 26 の TypeScript 実行と `node:sqlite` を使い、DSH はこれまでどおり CLI（`dsh --profile mugi --json`）で呼びます。Python 版は `runtime/` にフォールバックとして残しています。

## 構成

- `src/receiver.ts`: Webhook 受信、secret と server の検証、`/health`
- `src/events.ts`: Webhook / streaming 共通の preflight、gate、dedupe、enqueue
- `src/notify_scan.ts`: `i/notifications` のスキャン、スレッド単位のジョブ化、retry / dead letter
- `src/worker.ts`: SQLite キューを単一実行し、DSH の agent turn を呼ぶ
- `src/dsh_runner.ts`: `dsh` の起動、JSON イベントの解析、thread session の再利用
- `src/sync.ts`: `mugi-memory` の private ファイル同期と git commit / push。push 前に `git fetch origin main` と必要な `merge` を行い、コンフリクトしたら `merge --abort` で戻して競合ファイルをエラーに含める
- `src/scheduler.ts`: notify / catch-up / wander / maintenance のキュー投入。`finish-pr` は `self-improve-finish` ジョブを投入する
- `src/retention.ts`: 古いジョブ、固定返信 claim、日次カウント、レポートの削除
- `src/specified.ts`: specified（DM）の固定拒否、オーナー例外、日次レート制限
- `src/prompts.ts` と `src/prompts.json`: Python 版と同じプロンプト
- `src/command.ts`: 外部コマンド（`git` / `gh` / `rsync` / `systemctl` / `systemd-run`）を実行する `runCommand` と `CommandRunner` 型。テストではこの型を差し替える
- `src/self_improve.ts`: self-improve レーンの後処理。メタデータ `.mugi-self-improve.json` の検証、worktree の準備とブランチ作成、commit / push / PR 作成、CI 待機・ガードレール・レビュー・マージ・デプロイ準備のオーケストレーション、`finish-pr` 相当の `processFinishJob`
- `src/memory_organize.ts`: memory-organize レーンの後処理。固定ブランチ `chore/memory-organize` の open PR を取得し、worktree の clean 確認、メモリ用ガードレール、独立レビュー、マージ（デプロイなし）を実行する
- `src/pr_pipeline.ts`: PR の取得、必須チェックの評価と待機、変更パス・ファイル数・行数のガードレール、PR の状態検証、レビュー判定 JSON のパース、マージ、PR コメント
- `src/deploy.ts`: 実行ホストの main 更新、デプロイ前バックアップ（同期マニフェスト付き）、`rsync -a` 同期、バックアップからの復元、`deploy_pending.json`、`deploy-verify` の再起動・health 確認・ロールバック
- `dsh/self-improve-review.patch.yml`: レビュー用 DSH に `--patch` で適用する読み取り専用オーバーレイ。shell・web・browser・検索・mugi・PowerContext・subagent・workflow・skill・plugin-manager・jobs・schedule を無効化し、レビュー用のペルソナープレフィックスを設定する
- 共有の長期記憶は PowerContext の `mcp__powercontext__*` ツールと自動想起で参照します。既存の共有記憶の登録は Python 版の `runtime/mugi_runtime/powercontext_sync.py` を使います。
- `src/config.ts`, `src/store.ts`, `src/misskey_api.ts`, `src/gate.ts`, `src/preflight.ts`, `src/health.ts`, `src/thread_sessions.ts`

## 実行

```sh
node src/cli.ts receiver
node src/cli.ts worker
node src/cli.ts notify
node src/cli.ts notify-catchup
node src/cli.ts wander
node src/cli.ts self-improve
node src/cli.ts finish-pr 63
node src/cli.ts memory-organize
node src/cli.ts prune
node src/cli.ts enqueue-event
node src/cli.ts deploy-verify
```

環境変数と env ファイルは Python 版と同じです。`MUGI_RUNTIME_DIR` は従来の `~/mugi/runtime` を指したままにし、`.daily_limit_disabled` を共有します。TypeScript のコードは `~/mugi/runtime-ts` に置き、`config.ts` が自分のディレクトリを `TS_RUNTIME_ROOT` として DSH の harness 対象に含めます。

`finish-pr <number>` は既存の PR（旧 `chore/self-improve` ブランチを含む）を、新しい PR を作らずに同じパイプラインで仕上げるためのコマンドです。`self-improve-finish` ジョブをキューに入れ、結果（`queued` / `duplicate`）を表示します。worker が PR の head を worktree に checkout してから CI 待機・レビュー・マージ・デプロイへ進みます。同じ PR 番号のジョブは queued / running の間だけ dedupe key `self-improve-finish:<number>` で重複を防ぎ、done / failed になった後は再実行できます。`deploy-verify` は worker が起動する一時 systemd ユニットが実行する内部コマンドで、`deploy_pending.json` があればサービスを再起動して health を確認し、失敗時はバックアップから戻してロールバックします。`deploy_pending.json` が無ければ何もせず 0 で終わります。

## self-improve の自動チェック・レビュー・マージ・デプロイ

self-improve の DSH エージェントは worktree で改善を実装してテストを実行し、worktree 直下に `.mugi-self-improve.json`（`title`、`commit_message`、`pr_body`、`tests`）を書くだけです。commit / push / PR 作成 / マージは worker が担当します。エージェントには `GH_TOKEN` / `GITHUB_TOKEN` / `SSH_AUTH_SOCK` を渡さず、`GH_CONFIG_DIR` を空のディレクトリ、`GIT_SSH_COMMAND=false` にします（`dsh_runner.ts` の `isolatedGithub`）。

1. preflight: `git fetch origin main` のあと専用 worktree を `git reset --hard origin/main` と `git clean -fd` で清掃し、`chore/self-improve-YYYYMMDD-<jobId>` ブランチを `origin/main` から作る。リモートに同名ブランチがあれば停止してジョブを失敗にする。
2. エージェント実行後: メタデータを検証し、変更ファイルを検査し、commit / push して `gh pr create` で PR を作る。
3. CI 待機: `test`、`runtime-ts`、`secrets` の必須チェックを一定間隔でポーリングし、すべて成功するまで待つ。失敗・キャンセル・タイムアウト（既定 900 秒）ならマージしない。待機中に PR の head / base SHA が変わったら中断する。
4. ガードレール: 保護パス（`.github/**`、`scheduler-plugin/**`、`runtime/systemd/**`、`ts-runtime/src/self_improve*`、`ts-runtime/src/deploy*`、`ts-runtime/dsh/**`、`plugin/tool_cards_manifest.json`）、秘密情報パス（`private/**`、`.env*`、`*.pem`、`*.key`、`credentials*`）、変更ファイル数（既定 20）、変更行数（既定 600）を確認する。PR 作成直後（CI 待機の前）と CI 待機後の 2 回検査し、満たさなければマージせずジョブは done にする。
5. 独立レビュー: 新しいセッションの DSH を `--permission-mode read-only --approval-policy never --patch ts-runtime/dsh/self-improve-review.patch.yml` で起動し、PR の本文・差分・変更ファイル・CI 結果・ガードレール結果を渡す。オーバーレイはファイル読み取り・検索も含めてホストに触れるツールを無効化し、`MISSKEY_TOKEN` / `MUGI_*` の秘密情報系環境変数は除去する（モデル API キーは残す）。判定は JSON（`verdict`: `approve` / `reject`、`summary`、`findings`）で、パースできない場合や `approve` 以外はマージしない（fail closed）。判定は PR にコメントし、パースできない場合は生の出力を投稿せず generic な通知だけを残す。
6. マージ: マージ直前に head / base SHA を再取得して一致を確認し、`gh pr merge --merge --match-head-commit <head>` でマージする。マージコマンドが失敗しても PR を再取得して実際の状態を報告する（`MERGED` を「open のまま」とは報告しない）。マージ後に state が `MERGED` で merge commit があることを確認し、リモートの作業ブランチを best-effort で削除する。
7. デプロイ: 実行ホストの `~/mugi/mugi-misskey` が clean で main にいることを確認し、`git fetch origin main` と `git merge --ff-only origin/main` を行い、merge commit が `origin/main` の祖先であることを確認する。`deploy-verify` は再起動前に pending の `backupDir` が存在して読めることを確認し、ダメなら再起動せず pending を残す。`~/mugi/mugi-misskey`（バックアップ内では `repo`）、`~/mugi/dsh-plugin`、`~/mugi/runtime-ts`、`~/mugi/runtime` をバックアップ（同期マニフェスト付き）し、`rsync -a`（`--delete` なし）で `plugin/`、`ts-runtime/`、`runtime/` を同期する。その後 `deploy_pending.json` を書き、固定名の systemd 一時ユニット（`systemd-run --user --collect --unit=mugi-deploy-verify`）で `mugi-receiver.service` と `mugi-worker.service` を再起動して health を確認する。同名ユニットが実行中なら二重には起動しない。失敗時はバックアップから `repo`・`plugin`・`ts-runtime`・`runtime` の 4 つを戻し（同期マニフェストに載っているファイルだけを削除対象にし、実行ホスト固有のファイルは残す）、サービスを再起動してジョブを failed にする。`repo` の復元は作業ツリーのファイルを戻すだけで、git の ref・履歴は戻さない。`mugi-dsh-web.service` は自動では再起動しない。

worker はデプロイを同期したあとジョブを done にし、新しいジョブの取得を止めて draining に入り、一時ユニットの SIGTERM を待つ。SIGTERM が `MUGI_SELF_IMPROVE_RESTART_TIMEOUT`（既定 60 秒）以内に来なければ非ゼロ終了し、systemd の `Restart=on-failure` に任せる。再起動後の worker は起動時に `deploy_pending.json` が残っていれば `deploy-verify` を 1 回再実行する。

### 設定（環境変数と既定値）

| 変数 | 既定値 | 用途 |
| --- | --- | --- |
| `MUGI_SELF_IMPROVE_AUTO_MERGE` | `1` | 自動チェック・レビュー・マージ・デプロイを有効にする（`0` で PR 作成のみ） |
| `MUGI_SELF_IMPROVE_REPO` | `lqvp/mugi-misskey` | 対象 GitHub リポジトリ |
| `MUGI_SELF_IMPROVE_REQUIRED_CHECKS` | `test,runtime-ts,secrets` | 必須 CI チェック名（カンマ区切り） |
| `MUGI_SELF_IMPROVE_CI_TIMEOUT` | `900` | CI 待機の上限秒数 |
| `MUGI_SELF_IMPROVE_CI_POLL` | `15` | CI 待機のポーリング間隔秒数 |
| `MUGI_SELF_IMPROVE_REVIEW_TIMEOUT` | `600` | レビュー DSH の上限秒数 |
| `MUGI_SELF_IMPROVE_MAX_FILES` | `20` | 変更ファイル数の上限 |
| `MUGI_SELF_IMPROVE_MAX_LINES` | `600` | 変更行数（追加 + 削除）の上限 |
| `MUGI_SELF_IMPROVE_HEALTH_TIMEOUT` | `60` | 再起動後の health 確認の上限秒数 |
| `MUGI_SELF_IMPROVE_RESTART_TIMEOUT` | `60` | draining で SIGTERM を待つ上限秒数 |
| `MUGI_SELF_IMPROVE_PROTECTED_PATTERNS` | 保護パスの一覧 | 保護パスの glob をカンマ区切りで上書き |
| `MUGI_SELF_IMPROVE_SECRET_PATTERNS` | 秘密情報パスの一覧 | 秘密情報パスの glob をカンマ区切りで上書き |
| `MUGI_SELF_IMPROVE_REVIEW_PATCH` | `ts-runtime/dsh/self-improve-review.patch.yml` | レビュー用オーバーレイのパス |
| `MUGI_SELF_IMPROVE_REVIEW_PROVIDER` | 未設定 | レビュー DSH の provider 上書き（空ならプロファイル既定） |
| `MUGI_SELF_IMPROVE_REVIEW_MODEL` | 未設定 | レビュー DSH の model 上書き（provider と両方設定したときだけ有効） |
| `MUGI_SELF_IMPROVE_REVIEW_REASONING_EFFORT` | 未設定 | レビュー DSH の reasoningEffort 上書き |
| `MUGI_DSH_FALLBACK_PROVIDER` | 未設定 | 主モデルが API 上限・レート制限で失敗したときのフォールバック provider（空なら無効） |
| `MUGI_DSH_FALLBACK_MODEL` | 未設定 | フォールバック先の model（provider と両方設定したときだけ有効） |
| `MUGI_DSH_FALLBACK_REASONING_EFFORT` | 未設定 | フォールバック時の reasoningEffort |
| `MUGI_DEPLOY_BACKUP_DIR` | `~/.local/state/mugi/deploy-backups` | デプロイ前バックアップの保存先 |
| `MUGI_DEPLOY_PENDING_PATH` | `~/.local/state/mugi/deploy_pending.json` | デプロイ保留状態のパス |
| `MUGI_DEPLOY_SERVICES` | `mugi-receiver.service,mugi-worker.service` | 再起動するサービス |
| `MUGI_DEPLOY_PLUGIN_DIR` / `MUGI_DEPLOY_TS_RUNTIME_DIR` / `MUGI_DEPLOY_RUNTIME_DIR` | `~/mugi/dsh-plugin` / `~/mugi/runtime-ts` / `~/mugi/runtime` | 同期先のディレクトリ |

主モデルが API の上限・レート制限（402 / 429、`billing_error`、`quota`、`rate limit`）で失敗し、そのターンにツール呼び出しがない場合は、`MUGI_DSH_FALLBACK_PROVIDER` と `MUGI_DSH_FALLBACK_MODEL` のモデルへ一時オーバーレイで切り替えて 1 回だけ再実行します。ツール呼び出し後に失敗したターンは、Misskey 投稿やファイル編集の重複を避けるためフォールバックしません。

Python 版のフォールバック runtime にはこのパイプラインは入っていません。Python 版の `self-improve` は従来どおりエージェントが PR を作る手動フローです。

## memory-organize の自動チェック・レビュー・マージ

memory-organize の DSH エージェントは `chore/memory-organize` ブランチで整理し、`origin/main` と競合したときは両側の項目を残して解消してから、commit / push して open PR を作成または更新します。worker は `src/memory_organize.ts` でその PR を引き継ぎ、worktree が clean であること、PR が `chore/memory-organize` 向けに 1 件だけ開いていること、変更パスがメモリ用ガードレール内であることを確認し、`mergeable` が `MERGEABLE` になるまで待ってから、self-improve と同じ独立レビューを実行します。承認されればマージし、デプロイと worker 再起動は行わず、ブランチも削除しません。変更がない場合は PR を処理せず done にします。マージ完了と、PR を open のまま残した場合（ガードレール違反、競合、レビュー reject、待機タイムアウトなど）は done、worktree が dirty や PR 不在、想定外エラーは failed にします。

| 変数 | 既定値 | 用途 |
| --- | --- | --- |
| `MUGI_MEMORY_ORGANIZE_AUTO_MERGE` | `1` | 自動チェック・レビュー・マージを有効にする（`0` で PR を残す） |
| `MUGI_MEMORY_ORGANIZE_REPO` | `lqvp/mugi-memory` | 対象 GitHub リポジトリ |
| `MUGI_MEMORY_ORGANIZE_REQUIRED_CHECKS` | 空 | 必須 CI チェック名（カンマ区切り） |
| `MUGI_MEMORY_ORGANIZE_CI_TIMEOUT` | `900` | CI と mergeable 待機の上限秒数 |
| `MUGI_MEMORY_ORGANIZE_REVIEW_TIMEOUT` | `600` | レビュー DSH の上限秒数 |
| `MUGI_MEMORY_ORGANIZE_MAX_FILES` | `20` | 変更ファイル数の上限 |
| `MUGI_MEMORY_ORGANIZE_MAX_LINES` | `600` | 変更行数（追加 + 削除）の上限 |
| `MUGI_MEMORY_ORGANIZE_PROTECTED_PATTERNS` | 保護パスの一覧 | 保護パスの glob をカンマ区切りで上書き |
| `MUGI_MEMORY_ORGANIZE_SECRET_PATTERNS` | 秘密情報パスの一覧 | 秘密情報パスの glob をカンマ区切りで上書き |

## プラグインとの接続

`stream-plugin` と `scheduler-plugin` は、`~/mugi/runtime-ts/src/cli.ts` が存在すれば Node で TypeScript CLI を呼びます。`MUGI_RUNTIME_IMPL=python` で Python CLI に戻せます。`MUGI_RUNTIME_TS_CLI` で CLI のパスを上書きできます。Web ホストの再起動は不要で、プラグインの HMR 再読み込みで切り替わります。

## テストと検証

```sh
node --test test/*.test.ts
```

TS のテストは、store の dedupe と prune、specified の固定返信・重複・レート制限、オーナー例外、events の public / specified、通知の変換と catch-up のレート制限、retention、worker の dry-run を確認します。追加で、本番 DB のコピーに対する receiver の shadow 実行、worker の dry-run、実 DSH への `dsh_runner` 実行、一時 git リポジトリでの `syncMemory` を確認しました。

## フォールバック

Python 版の systemd ユニットと `~/mugi/runtime` は残しています。切り戻すときは、バックアップした `mugi-receiver.service` / `mugi-worker.service` を戻して `daemon-reload` し、Python サービスを起動します。プラグインも Python に戻す場合は `MUGI_RUNTIME_IMPL=python` を設定して HMR 再読み込みするか、`~/mugi/runtime-ts/src/cli.ts` を退避します。
