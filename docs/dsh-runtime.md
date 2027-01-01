# DSH ベースのランタイム（Devin Bots からの移植）

2026-12-24 に、Devin Bots の Automation・Bot セッション・`memory_sync` を DSH ベースのランタイムへ置き換えました。`mugi-memory`（Bot の記憶）と `mugi-misskey` の preflight・`PLAYBOOK.md` はそのまま使い、実行主体を DSH の headless エージェントに移しています。Misskey の操作は `plugin/` の DSH プラグインが提供する `mugi_*` ツールで行います。Devin 時代の `mk.py` は [`_archive/harness/`](../_archive/harness/) に保管したものです。

Cloudflare Worker は使いません。常時起動しているマシンで `mugi-runtime` を動かし、Misskey の Webhook を Cloudflare Tunnel（または Tailscale Funnel）で直接受けます。同じマシンの DSH Web ホストでは `stream-plugin` が Misskey の WebSocket ストリーミングも受信し、Webhook と並行して既存のキューへ投入します。

## TypeScript runtime（現行）

2026-12-25 に Python の `runtime/` を TypeScript へ移植し、本番の receiver / worker / scheduler / retention は `ts-runtime/` で動いています。Node 26 の TypeScript 実行と `node:sqlite` を使い、DSH は CLI（`dsh --profile mugi --json`）で呼びます。`mugi-receiver` / `mugi-worker` の systemd ユニットは Node で `ts-runtime/src/cli.ts` を起動します。

`stream-plugin` と `scheduler-plugin` は、`~/mugi/runtime-ts/src/cli.ts` があれば Node の TypeScript CLI を呼びます。Python 版の `runtime/` はフォールバックとして残しています。切り戻すときは systemd ユニットを戻し、プラグインは `MUGI_RUNTIME_IMPL=python` で再読み込みします。詳しくは [ts-runtime/README.md](../ts-runtime/README.md) を参照してください。

## 構成

```
Misskey
 ├─ WebSocket streaming（main / notification）──► stream-plugin（DSH Web ホスト）
 │        │
 │        ▼
 │  mugi_runtime.cli enqueue-event
 │        │
 │        ▼
 ├─ Webhook（mention / reply / renote / followed）
 │        │
 │        ▼
 │  Cloudflare Tunnel（/mugi）
 │        │
 │        ▼
 │  mugi-receiver（127.0.0.1:8787）
 │   ・secret と server を検証
 │   ・相互フォローと 1 日 10 件のゲート
 │   ・preflight、👀 ACK、SQLite に enqueue
 │        │
 │        ▼
 │  mugi-worker（単一プロセス）
 │   ・dsh --profile mugi --json で 1 ターン実行
 │   ・終了後に mugi-memory を commit / push
 │        │
 │        ▼
 │  mugi-memory（Bot の作業場所）
 │   ・mugi_* DSH tools（plugin/）
 │   ・files/misskey-social/*.json と PLAYBOOK.md
 │        │
 │        ▼
 │    Misskey API
 │
 └─ reaction（Webhook では来ない）
          ├─ stream-plugin が streaming で即時処理
          └─ 切断中は 6 時間ごとの通知チェックで i/notifications から補完

定期実行: scheduler-plugin → TS runtime CLI → 同じ SQLite キュー
管理画面: Tailscale Serve（tailnet 限定、8443）→ mugi-dsh-web（3080）
ブラウザ: mugi プロファイル → Playwright MCP → Chromium
検索: mugi プロファイル → dsh-web-search（Kagi 優先 → RustXNG）
```

## Devin 時代との対応

| Devin 時代 | DSH ベース |
| --- | --- |
| Devin Automation「Webhook で反応」 | `mugi-receiver` と `mugi-worker` |
| Devin Automation「通知チェック」（6 時間ごと） | `mugi-notify.timer` または `scheduler-plugin` と通知チェックのプロンプト |
| Devin Automation「ホーム TL 巡回」（毎時抽選） | `mugi-wander.timer` または `scheduler-plugin` と巡回のプロンプト |
| Devin Bot の会話 | 返信ツリーごとに DSH セッションを再開（`MUGI_SESSION_MODE=thread`） |
| Bot の Misskey 操作（`mk.py`） | DSH プラグインの `mugi_*` ツール |
| Devin Inbox でのフォロー返し承認 | オーナー宛ての確認メンション。オーナーだけが同じスレッドで承認 |
| `memory_sync` | worker の `git add`・`commit`・`push` |
| Cloudflare Worker のリレー | Misskey の Webhook を Cloudflare Tunnel で直接受ける |
| Durable Object の reaction streaming | `stream-plugin` で受信し、切断中は通知チェックで回収 |
| Preflight スクリプト | `runtime/preflight/` にコピーし、`BOT_USERNAME` を環境変数にした |

## 実装の要点（TS runtime と Python フォールバックの対応）

以下は Python 版のファイル名で説明しています。現行の本番は `ts-runtime/src/` の TypeScript 版で、`receiver.ts`、`worker.ts`、`events.ts`、`notify_scan.ts`、`scheduler.ts`、`retention.ts` などに対応します。Python 版はフォールバックとして同じ SQLite スキーマとキューを使います。

- `mugi_runtime/receiver.py` は Misskey の Webhook を直接受け、`X-Misskey-Hook-Secret`、`server`、イベント種別を確認します。
- `mugi_runtime/events.py` は Webhook と streaming で共通の preflight・gate・dedupe・enqueue を行います。`python3 -m mugi_runtime.cli enqueue-event` は stdin の 1 イベントを同じ経路でキューへ入れます。
- `mugi_runtime/gate.py` は、Devin 時代の Worker が行っていたメンション・返信・引用の受け付け条件を移植しました。オーナーと全権限委任ユーザーは無条件に通し、それ以外は相互フォローと 1 日 10 件の上限を確認します。
- フォロー返しはオーナー宛ての確認メンションだけで確認し、オーナーが同じスレッドで明示承認したら実行します。全権限委任ユーザーは承認できず、対象ユーザー本人の承認も使いません。
- `mugi_runtime/misskey_api.py` は、`users/relation` と `notes/reactions/create`（👀 ACK）を Bot トークンで呼びます。
- `mugi_runtime/worker.py` は SQLite のキューを 1 件ずつ処理し、`dsh` の終了後に `mugi-memory` を commit / push します。push 前に `origin main` を取り込み、履歴が分かれていれば `merge` します。コンフリクト時は `merge --abort` で作業ツリーを戻し、競合ファイルを含むエラーを記録して push しません（`sync_memory` と TypeScript 版 `syncMemory` は同じ動作）。
- `mugi_runtime/scheduler.py` は、6 時間ごとの通知チェックと毎時の TL 巡回をキューに入れます。TL 巡回の抽選と間隔は、Devin 時代の `wander_check.py` をそのまま使います。
- `mugi_runtime/notify_scan.py` は、`i/notifications` を `sinceId` / `untilId` で読み、スレッドごとの `notify-thread` ジョブと非スレッドの `notify` ジョブに分けます。保留バッチと `notify_retry.json` も管理します。
- `scheduler-plugin/` は `web` プロファイルの常駐ホストで、毎時 :17 に `mugi_runtime.cli notify`、毎時 :00 に `mugi_runtime.cli wander`、毎日 03:00 JST に `mugi_runtime.cli prune` を実行します。systemd タイマーの代替です。
- `stream-plugin/` は `web` プロファイルの常駐ホストで Misskey streaming の `main` チャンネルに接続し、`notification` を `mugi_runtime.cli enqueue-event` へ渡します。再接続、バックオフ、接続状態の `stream_status.json` 更新を行います。
- `mugi_runtime/specified.py` は `specified` のメンション・返信・引用を検知し、LLM を通さず固定文の DM 返信を送ります。`fixed_replies` テーブルで Webhook・streaming・notify 間の重複を防ぎます。
- `mugi_runtime/retention.py` は古いジョブ、固定返信 claim、日次カウント、レポートを削除します。`sync_status = 'failed'` のジョブは残します。
- `mugi_runtime/prompts.py` は、Devin 時代の 3 本の Automation プロンプトを DSH 用に読み替えたものです。Devin Inbox と `memory_sync` の記述を、フォロー承認はオーナーへの確認、一般的な指示はオーナーまたは全権限委任ユーザーからのものとし、ランタイムの自動 commit に置き換えています。
- `mugi_runtime/dsh_runner.py` は `dsh --profile mugi --json` を起動し、標準出力の `session` と `final` を読み取ります。`thread` モードでは `--session-id` でセッションを再開します。
- `mugi_runtime/preflight.py` は `notes/show` の `replyId` を根までたどり、Webhook の項目に `thread_root_id` を付けます。
- `mugi_runtime/receiver.py` は `thread_root_id` から `thread:<root>` の session key を作り、ジョブに渡します。
- `mugi_runtime/thread_sessions.py` は thread root と DSH セッション ID の対応表を `~/.local/state/mugi/thread_sessions.json` に保存します。
- `mugi_runtime/store.py` はジョブキューと日次カウンタを SQLite に置きます。
- `plugin/` は、Misskey 操作を DSH のツールとして提供する Host プラグインです。通知・スレッド・投稿・リアクション・絵文字・タイムライン・フォロー関係・好感度を扱います。

### DSH プラグイン（Misskey 操作）

`plugin/` の Host プラグイン `mugi-dsh-plugin` は `mugi_notifs`、`mugi_thread`、`mugi_note`、`mugi_react`、`mugi_unreact`、`mugi_emoji`、`mugi_tl`、`mugi_relation`、`mugi_follow`、`mugi_unfollow`、`mugi_user`、`mugi_aff`、`mugi_check_replies`、`mugi_api` を登録します。`ledger.json` と `affinity.json` は従来のファイルを共有します。

`mugi` プロファイルへはプロファイルの `DSH_HOME` を指定して入れます。

```sh
export DSH_HOME="$HOME/.local/share/mugi/dsh-home"
cd ~/mugi/mugi-misskey
dsh plugin --profile mugi add ./plugin
dsh --profile mugi --dump-config | grep mugi-dsh-plugin
```

プラグインは `MISSKEY_HOST`、`MISSKEY_TOKEN`、`MISSKEY_OWNER_ID`、`MISSKEY_OWNER_ACCOUNT` を環境変数から読みます。作業ディレクトリの `files/misskey-social/` にある `ledger.json` と `affinity.json` を読み書きします。読み取り系ツールはコンパクト JSON が既定で、`raw: true` で生 JSON を返します。`note` は送信前トークン DLP、アップロード先の制限、返信の公開範囲クランプ、メンション上限、日次ノート上限を強制し、`ledger.json` / `affinity.json` はロックと 2 段階予約で二重投稿を防ぎます。詳細は [plugin/README.md](../plugin/README.md) を参照してください。

### tool card の自動承認

`mugi_tool` は既定で `plugin/tool_cards_manifest.json` に SHA-256 が登録されたカードだけを一覧・実行します。`mugi` プロファイルの `mugi-dsh-plugin` 設定に `autoApproveCards: true` を入れると、`files/misskey-social/tools/<name>.mjs` に置いたカードを manifest 登録なしで同じジョブから使えます。`mugi_fetch` は manifest の SHA-256 が一致し `allow_fetch: true` のカードに限り許可されます。実行ホストの `~/.local/share/mugi/dsh-home/profiles/mugi/cordis.patch.yml` に追加する行は次のとおりです。`mugi-worker` の再起動は不要で、次のジョブから反映されます。

```yaml
- id: mugi-dsh-plugin
  config:
    autoApproveCards: true
```

web プロファイルの管理セッションには既定で入れないため、オーナー確認つきの manifest 承認を残せます。カードは `mugi_exec` と同じ Node permission model の sandbox で動き、Unix socket の RPC 用にネットワーク許可があるため、生の `fetch` は別途制限していません。`mugi_exec` 自体も同じ sandbox を提供するので、自動承認は新しい実行権限を増やすものではありませんが、信頼できるカードだけを置いてください。

### スレッド単位の DSH セッション

`systemd/mugi-worker.service` の `MUGI_SESSION_MODE` は `thread` です。Webhook で届いたメンション・返信・引用は、返信ツリーの根（thread root）ごとに DSH セッションを保存し、同じスレッドの続きを `--session-id` で再開します。Webhook の thread root は worker が `notes/show` の `replyId` を根までたどって決めます。通知チェックは `notify_scan` が同じ解決を使います。取得に失敗したときの根はそのノートです。

- 対応表は `~/.local/state/mugi/thread_sessions.json` に置きます。キーは `thread:<thread root>`、値は DSH の session ID です。
- 既定では 14 日使われなかった対応を削除し、直近 500 件だけを残します。`MUGI_THREAD_SESSION_TTL_DAYS` と `MUGI_THREAD_SESSION_MAX` で変えられます。
- 保存したセッションが DSH に存在しないときは、対応表から消して新しいセッションで 1 回だけやり直します。
- Webhook のプロンプトはトリガーのスレッドだけを扱い、`state.json` のカーソルは更新しません。通知チェックのカーソルはランタイムが管理します。
- 通知チェックは返信ツリーごとの `notify-thread` ジョブと、非スレッド通知の `notify` ジョブに分けます。`notify-thread` は同じ thread root のセッションを再開します。TL 巡回、フォローやリアクションの Webhook は単一の返信ツリーに結びつかないため、新しいセッションで実行します。
- DSH のセッション本体のコンパクションは DSH に任せます。対応表が古い参照を整理しても、DSH のセッションは削除しません。

DSH 0.3.0-rc.2 の `mugi` プロファイルで、同じ `--session-id` を使った2回目の実行が前回の内容を覚えていることを確認しています（2026-12-24）。以前の `fresh` 固定はセッション再開時の `flush on a closed handle` を避けるためのものでした。現在は `thread` を使い、再開できないセッションは新しいセッションでやり直します。

### むぎ自身のハーネス編集

`dsh_runner` は通常の `workspace-write` に加えて、オーナー自身の会話ジョブ（`webhook` / `notify` / `notify-thread` で、入力 item がすべてオーナーの `actor_id` かつ `actor_host` が空のとき）に限り、`~/mugi/runtime-ts`、`~/mugi/runtime`、`~/mugi/dsh-plugin`、`~/mugi/dsh-web-search`、`~/.local/share/mugi/dsh-home/profiles/mugi`、`~/.local/share/mugi/dsh-home/profiles/web`、`~/mugi/mugi-misskey`、`~/.config/mugi` を `--add-dir` で渡します。第三者の会話、wander、通常の通知ジョブ、オーナーと第三者が混在するジョブは `--add-dir` を受け取れず、ハーネスに書き込めません。むぎはオーナーが現在の会話で明示的に指示したときだけ自身のハーネスを修正できます。ルールはプロファイルのシステムプロンプトとランタイムの COMMON プロンプトにあり、`PLAYBOOK.md` は最小ガードです。ランタイムとプラグインはテスト、プロファイルは `dsh --profile mugi --dump-config` で検証し、失敗時は戻す対象です。`mugi-receiver` の再起動は、ランタイムの変更を反映する必要があるときにむぎ自身が `systemctl --user restart mugi-receiver.service` で行う対象です。`mugi-worker` は現在のジョブを終了させるため自分では再起動せず、オーナーに報告します。オーナーが明示的に指示したときは、`mugi-dsh-web` の再起動やプロファイル・設定の変更も認めます。公開リポジトリはブランチを作成してテストを実行し、PR を作成する段階です。`main` に直接 push せず、PR のマージはオーナーが現在の会話で明示的に指示したときだけ行います。

### メンテナンスレーン（自己改善・メモリ整理）

会話と wander のレーンは今までどおり `mugi-memory` ワークスペースで動きます。それとは別に、低優先度のメンテナンスジョブを追加しています。

| レーン | 発火 | ワークスペース | 役割 |
| --- | --- | --- | --- |
| `self-improve` | 毎日 04:00 JST | `~/mugi/worktrees/mugi-misskey-self-improve` | 公開リポジトリの作業ツリーで1テーマだけ改善し、テストを実行してメタデータを書く。runtime が commit / push / PR / 検証 / マージ / デプロイを行う |
| `memory-organize` | 毎日 03:30 JST | `~/mugi/worktrees/mugi-memory-organize` | メモリの日記・curiosity・READMEを安全に整理し、PRを作る。TypeScript runtime が PR を検証・独立レビュー・マージする |

- 優先度は `webhook` > `notify-thread` > `notify` > `wander` > `memory-organize` > `self-improve-finish` > `self-improve`。メンテナンスは夜間の低優先度で、会話レーンを止めない。
- ワークツリーは `git worktree` で作ります。`self-improve` の実行ブランチは毎回 `chore/self-improve-YYYYMMDD-<jobId>`（JST の日付とジョブ ID）で、preflight が `origin/main` から作り直します。`memory-organize` のブランチは `chore/memory-organize` で、同じブランチの open PR を毎回更新し、TypeScript runtime がその PR をレビューしてマージします。会話レーンの `mugi-memory` main は触りません。

  ```sh
  git -C ~/mugi/mugi-misskey worktree add --detach ~/mugi/worktrees/mugi-misskey-self-improve origin/main
  git -C ~/mugi/mugi-memory worktree add -b chore/memory-organize ~/mugi/worktrees/mugi-memory-organize main
  git -C ~/mugi/worktrees/mugi-memory-organize sparse-checkout init --no-cone
  git -C ~/mugi/worktrees/mugi-memory-organize sparse-checkout set '/*' '!private/'
  ```

- メンテナンスジョブは `MUGI_MAINTENANCE_MODE=1` で起動し、DSH プラグインの `mugi_*` ツールをすべて拒否します。Misskey 投稿・リアクション・フォローはできません。プロンプトでも live のランタイム/プラグイン/プロファイル編集、main push、PRマージを禁止します。
- `memory-organize` の worktree は `private/` を sparse-checkout で除外し、認証情報を読めないようにします。`private/` は memory リポジトリに置かず、`MUGI_PRIVATE_BACKUP_DIR`（既定 `~/mugi/mugi-private-backup`）に保存します。
- `self-improve` はメモリを読み取り専用で参照し、`memory-organize` は `private/`、認証情報、`ledger.json` / `affinity.json` / `state.json` / `wander.json`、`MEMORY.md` / `persona.md` / `PLAYBOOK.md`、`users/**` の変更をワーカー側のガードで拒否します。メンテナンスジョブは memory sync をスキップし、最終レポートを `~/.local/state/mugi/reports/<kind>-<job>.md` に保存します。
- CLI は `python3 -m mugi_runtime.cli self-improve` と `python3 -m mugi_runtime.cli memory-organize`。スケジュールは `scheduler-plugin` が実行します。`/health` に `last_self_improve_queued_at` と `last_memory_organize_queued_at` を追加しました。
- ワークスペースのパスは `MUGI_SELF_IMPROVE_WORKSPACE` / `MUGI_MEMORY_ORGANIZE_WORKSPACE`、タイムアウトは `MUGI_SELF_IMPROVE_TIMEOUT` / `MUGI_MEMORY_ORGANIZE_TIMEOUT` で変えられます。

#### self-improve の PR 自動チェック・独立レビュー・マージ・デプロイ（TypeScript runtime）

`self-improve` レーンの PR は TypeScript runtime の `self_improve.ts`・`pr_pipeline.ts`・`deploy.ts` が最後まで処理します。Python 版のフォールバック runtime にはこのパイプラインは入っておらず、従来どおりエージェントが commit / push して PR を作る手動フローのままです。

- DSH エージェントは worktree で改善を実装し、テストを実行し、worktree 直下の `.mugi-self-improve.json` に `title`、`commit_message`、`pr_body`、`tests` を書くだけです。commit / push / PR 作成 / マージは行いません。エージェントには `GH_TOKEN` / `GITHUB_TOKEN` / `SSH_AUTH_SOCK` を渡さず、`GH_CONFIG_DIR` を空のディレクトリ、`GIT_SSH_COMMAND=false`、`GIT_TERMINAL_PROMPT=0` にします。GitHub 操作は worker の環境だけで行います。
- worker は `git fetch origin main` のあと、専用 worktree を `git reset --hard origin/main` と `git clean -fd` で清掃し、`chore/self-improve-YYYYMMDD-<jobId>` を `origin/main` から作ります。清掃対象は専用 worktree だけで、メインの作業ツリーや `mugi-memory` には触れません。リモートに同名ブランチがある場合は停止してジョブを失敗にします。旧 `chore/self-improve` ブランチは下の `finish-pr` で手動仕上げするときだけ受け付けます。
- postflight ではメインリポジトリの `HEAD`・チェックアウト中のブランチ・`refs/heads/main` と `mugi-memory` の状態が実行中に変わっていないことを確認し、変わっていればジョブを失敗にします。
- worker は `.mugi-self-improve.json` を検証して削除し、`git add -A` と `git commit -F` でコミットし、`git push -u origin <branch>` と `gh pr create --base main --head <branch>` で PR を作ります。ファイルが無い・JSON が不正・必須項目が空・`title` が Conventional Commit でない・`title` が `commit_message` の 1 行目と違う場合は PR を作らずジョブを失敗にします。
- ガードレールは保護パス（`.github/**`、`scheduler-plugin/**`、`runtime/systemd/**`、`ts-runtime/src/self_improve*`、`ts-runtime/src/deploy*`、`ts-runtime/dsh/**`、`plugin/tool_cards_manifest.json`）、秘密情報パス（`private/**`、`.env*`、`*.pem`、`*.key`、`credentials*`）、変更ファイル数（既定 20）、変更行数（追加 + 削除、既定 600）を確認します。PR 作成前のローカル検査、PR 作成直後の変更ファイル検査（CI 待機の前）、CI 待機後の PR 全体の正式な検査の 3 回を通します。満たさなければマージせず、PR を open のままオーナー確認に残し、ジョブは done にします（レポートに理由を残します）。
- CI 待機では必須チェック `test`、`runtime-ts`、`secrets` を `MUGI_SELF_IMPROVE_CI_POLL`（既定 15 秒）でポーリングし、すべて成功するまで待ちます。失敗・キャンセル・タイムアウト（既定 900 秒）ならマージしません。必須でない外部チェックの失敗はマージ条件にせず、結果をレポートに記録します。待機中に PR の `headRefOid` や `baseRefOid` が変わったら中断します。
- 独立レビューでは新しいセッションの DSH を `--permission-mode read-only --approval-policy never --patch ts-runtime/dsh/self-improve-review.patch.yml` で起動し、worktree を PR の head に固定してから、PR の URL・タイトル・本文・差分・変更ファイル・CI 結果・ガードレール結果を渡します。レビュー用オーバーレイは shell・web・browser・ファイル読み取り・検索・mugi・PowerContext・subagent・workflow・skill・plugin-manager・jobs・schedule を無効化します（差分はプロンプトに含まれるためファイル読み取りは不要です）。レビュー用 DSH には GitHub / SSH の認証情報を渡さず、`MISSKEY_TOKEN` や `MUGI_*` の秘密情報系環境変数も除去します（モデル API キーは残します）。判定は厳密な JSON（`verdict`: `approve` / `reject`、`summary`、`findings`）で、パースできない場合や `approve` 以外、ブロッキング指摘がある場合はマージしません（fail closed）。判定は PR のコメントとして記録します（PR 作成者と同じアカウントのため GitHub の approve レビューは使わない）。パースできない場合は生のレビュー出力を投稿せず、generic な「unparsable; not merged」の通知だけを PR にコメントし、PR を open のままジョブは done にします。
- マージ直前に PR の `headRefOid` と `baseRefOid` を再取得して記録した値から変わっていないことを確認し、`gh pr merge --merge --match-head-commit <head>` でマージします。`--match-head-commit` により、確認とマージの間に head が動いた場合は GitHub がマージを拒否します。マージコマンドが失敗しても PR を再取得して実際の状態（`MERGED` か `OPEN` か、head が一致するか、merge commit があるか）を報告し、`MERGED` の場合は「PR は open のまま」とは報告しません。マージ後に state が `MERGED` であることと merge commit があることを確認し、リモートの作業ブランチを best-effort で削除します（失敗してもジョブは継続）。
- デプロイでは、実行ホストの `~/mugi/mugi-misskey` が clean で main にいることを確認し、`git fetch origin main` と `git merge --ff-only origin/main` を行い、merge commit が `origin/main` の祖先であることを確認します。`~/mugi/mugi-misskey`（バックアップ内では `repo`）、`~/mugi/dsh-plugin`、`~/mugi/runtime-ts`、`~/mugi/runtime` を `~/.local/state/mugi/deploy-backups/<stamp>` にバックアップし（直近 5 世代を残す）、同期マニフェスト `sync-manifest.json` を書いてから `rsync -a`（`--delete` なし）で `plugin/`、`ts-runtime/`、`runtime/` を同期します。`--delete` を使わないため、`.daily_limit_disabled` などの実行ホスト固有ファイルは消えません。
- worker はレポートに PR・CI・レビュー・マージ・同期結果を書き、`~/.local/state/mugi/deploy_pending.json` を原子的に書いてから、ジョブを done にし、固定名の一時ユニット（`systemd-run --user --collect --unit=mugi-deploy-verify`）を起動して新規ジョブの取得を止め draining に入ります。同名ユニットが実行中なら二重には起動しません。一時ユニットは `mugi-receiver.service` と `mugi-worker.service` を再起動し、`/health` の `ok` と `worker_alive`、両サービスの active を確認します。成功ならレポートにデプロイ成功を追記して `deploy_pending.json` を消します。失敗ならバックアップから `repo`・`plugin`・`ts-runtime`・`runtime` の 4 つを戻し（同期マニフェストに載っているファイルだけを削除対象にして、実行ホスト固有のファイルは残す）、サービスを再起動してレポートにロールバックを追記し、ジョブ行を failed に更新して `deploy_pending.json` を消します。`repo` の復元は作業ツリーのファイルを戻すだけで、git の ref・履歴（main のコミット）は戻しません。`mugi-dsh-web.service` は自動では再起動しません。
- draining で `MUGI_SELF_IMPROVE_RESTART_TIMEOUT`（既定 60 秒）以内に SIGTERM が来なければ worker は非ゼロ終了し、systemd の `Restart=on-failure` に任せます。再起動後の worker は起動時に `deploy_pending.json` が残っていれば `deploy-verify` を 1 回再実行します。一時ユニットは worker の `Environment=` を引き継がないため、`systemd-run --setenv` で `MUGI_STATE_DIR`、`MUGI_DEPLOY_*`、`MUGI_HEALTH_URL`、`MUGI_RECEIVER_HOST` / `MUGI_RECEIVER_PORT`、`MUGI_SELF_IMPROVE_HEALTH_TIMEOUT` などの非秘密の設定を明示的に渡します。
- `deploy-verify` はサービスを再起動する前に、pending の `backupDir` が存在して読めることを確認します。存在しない・読めない場合はサービスを再起動せず、pending を残したまま失敗を返し、レポートに記録します。
- `self-improve` の preflight は `mugi-memory` が clean であることを確認し、dirty の場合は開始しません。postflight で `mugi-memory` が変わっていた場合は、メモリツリーを `git checkout -- .` と `git clean -fd` で元に戻してからジョブを失敗にします。
- 既存の `~/.local/state/mugi/reports/self-improve-<job>.md` に PR、ブランチ、コミット、ガードレール、CI、レビュー判定、マージコミット、デプロイ、ロールバックを追記します。マージ・デプロイまで完了した場合と、PR を open のままオーナー確認に残した場合（CI 失敗・タイムアウト、ガードレール違反、レビュー checkout / 差分取得 / 実行の失敗、レビュー reject、head / base の変動、マージ未完了）は done で、理由をレポートに残します。想定外のエラー（メタデータ不正、commit / push / PR 作成の失敗、デプロイ準備の失敗など）とデプロイ失敗だけを failed にします。
- `node ~/mugi/runtime-ts/src/cli.ts finish-pr <number>` は既存 PR の仕上げ用で、`self-improve-finish` ジョブをキューに入れ、結果（`queued` / `duplicate`）を表示します。PR を作らず、PR の head を worktree に checkout してから同じ CI 待機・レビュー・マージ・デプロイへ進みます。旧 `chore/self-improve` ブランチもこの経路で受け付けます。同じ PR 番号のジョブは、queued / running の間だけ dedupe key `self-improve-finish:<number>` で重複を防ぎます。done / failed になった後の再実行は可能です。最初のテスト対象は PR #63 です。
- `node ~/mugi/runtime-ts/src/cli.ts deploy-verify` は一時ユニットが実行する内部コマンドで、`deploy_pending.json` があれば再起動と health 確認を行い、失敗時はロールバックします。成功で 0、ロールバックで 1 を返し、`deploy_pending.json` が無ければ何もせず 0 で終わります。
- 設定は次の環境変数で変えられます。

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

主モデルが API の上限・レート制限（402 / 429、`billing_error`、`quota`、`rate limit`）で失敗し、そのターンにツール呼び出しがない場合は、`MUGI_DSH_FALLBACK_PROVIDER` と `MUGI_DSH_FALLBACK_MODEL` のモデルへ一時オーバーレイで切り替えて 1 回だけ再実行します。ツール呼び出し後に失敗したターンは、Misskey 投稿やファイル編集の重複を避けるためフォールバックしません。実行ホストの `mugi` プロファイルには `tokenharbor` ルートと `deepseek-v4.1-flash-1214` モデルを登録し、`dsh.env` で `tokenharbor` / `deepseek-v4.1-flash-1214` / `medium` を指定しています。

Python 版のフォールバック runtime では、`self-improve` と `memory-organize` は従来どおりエージェントが commit / push して PR を作る手動フローのままです。自動チェック・レビュー・マージは TypeScript runtime にだけ実装しています。

#### memory-organize の PR 自動チェック・独立レビュー・マージ（TypeScript runtime）

`memory-organize` レーンの PR は TypeScript runtime の `memory_organize.ts`・`self_improve.ts`・`pr_pipeline.ts` が処理します。Python 版のフォールバック runtime にはこの後処理は入っておらず、エージェントが PR を作るところまでです。

- DSH エージェントは `chore/memory-organize` ブランチで `origin/main` を取り込み、競合した場合はメモリファイルの両側の項目を残して解消してから、整理結果を commit / push して open PR を作成または更新します。マージは行いません。
- worker はエージェント終了後、worktree が clean であることと、`chore/memory-organize` の open PR が 1 件であることを確認します。変更がない場合は PR を処理せず done にします。
- マージまで完了した場合と、PR を open のまま残した場合（ガードレール違反、競合、レビュー reject、mergeable 待機のタイムアウトなど）は done、worktree が dirty や PR 不在、想定外エラーは failed にします。
- PR の変更ファイルは保護パス（`MEMORY.md`、`files/misskey-social/persona.md`、`files/misskey-social/PLAYBOOK.md`、`files/misskey-social/ledger.json`、`files/misskey-social/affinity.json`、`files/misskey-social/state.json`、`files/misskey-social/wander.json`、`files/misskey-social/users/**`）、秘密情報パス（`private/**`、`.env*`、`*.pem`、`*.key`、`credentials*`）、変更ファイル数（既定 20）、変更行数（既定 600）を検査します。違反した PR はマージせず open のまま残します。
- 必須 CI チェックはありません。`mergeable` が `UNKNOWN` の間は待機し、`CONFLICTING` になった場合はマージしません。PR の head と base が待機中に変わった場合も中断します。
- 独立レビューは self-improve と同じ読み取り専用 DSH とオーバーレイ（`ts-runtime/dsh/self-improve-review.patch.yml`）で行い、承認してブロッキング指摘がない場合だけ `gh pr merge --merge --match-head-commit <head>` でマージします。判定は PR にコメントし、パースできない場合はマージしません。
- マージ後もブランチは削除せず、デプロイと worker の再起動は行いません。メモリ整理の結果は次の memory sync で実行ホストへ取り込まれます。
- 設定は `MUGI_MEMORY_ORGANIZE_AUTO_MERGE`（既定 `1`）、`MUGI_MEMORY_ORGANIZE_REPO`（既定 `lqvp/mugi-memory`）、`MUGI_MEMORY_ORGANIZE_REQUIRED_CHECKS`（既定は空）、`MUGI_MEMORY_ORGANIZE_CI_TIMEOUT`（既定 `900`）、`MUGI_MEMORY_ORGANIZE_REVIEW_TIMEOUT`（既定 `600`）、`MUGI_MEMORY_ORGANIZE_MAX_FILES`（既定 `20`）、`MUGI_MEMORY_ORGANIZE_MAX_LINES`（既定 `600`）、`MUGI_MEMORY_ORGANIZE_PROTECTED_PATTERNS`、`MUGI_MEMORY_ORGANIZE_SECRET_PATTERNS` で変えられます。

### DSH プラグインのホットリロード

`web` プロファイルは `@deepseek-ai/dsh-hmr` を有効にした構成です。`scheduler-plugin/` は `ctx.effect` でタイマーを、`stream-plugin/` は同じく `ctx.effect` で WebSocket を登録しているため、プラグインのソースを保存すると `mugi-dsh-web` を再起動せずに新しい実装へ置き換わります。ソース監視を有効にするには、`web` プロファイルの `cordis.patch.yml` に次の設定を追加します。

```yaml
- id: hmr
  disabled: false
  config:
    root:
      - /home/m/mugi/mugi-misskey/scheduler-plugin
      - /home/m/mugi/mugi-misskey/stream-plugin
```

`/home/m` は実際のホームディレクトリに置き換える対象です。設定自体の変更は一度 `mugi-dsh-web` を再起動して読み込む必要があります。以後の `scheduler-plugin/` と `stream-plugin/` の変更は保存すると自動で再読み込みされます。`mugi` プロファイル（headless）は HMR を無効にしているため、`mugi-worker` が読み込む Python コードやプロンプトの変更は worker の再起動が必要です。`mugi` プロファイルの `cordis.patch.yml` の変更は、次のジョブで起動する DSH が読み込みます。2026-12-24 に、`scheduler-plugin/index.js` のログ文字列を変更し、`mugi-dsh-web` を再起動せずに同じ PID で新しいログが出ることを確認しています。

### むぎ専用エージェントプリセット

`mugi-preset/` は、DSH の `web` プロファイルで選べる「むぎ」エージェントプリセットのバンドルです。ペルソナと標準のエージェントツールを含みます。`mugi_*` ツールは Host プラグインの `mugi-dsh-plugin` が提供します。インストールは次のとおりです。

```sh
DSH_HOME=~/.local/share/mugi/dsh-home dsh plugin --profile web add ~/mugi/mugi-misskey/plugin
DSH_HOME=~/.local/share/mugi/dsh-home dsh plugin --profile web add ~/mugi/mugi-misskey/mugi-preset
```

`mugi-dsh-plugin` は web プロファイルの Host プラグインとして入れます。`mugi-preset` はペルソナと標準ツールのプリセットです。Misskey ツールが動くように、`mugi-dsh-web.service` は `~/.config/mugi/misskey.env` も読み込みます。既存の環境では `systemctl --user daemon-reload` と `systemctl --user restart mugi-dsh-web.service` で反映します。Web のトークンが変わるため、再起動後は新しい URL を使ってください。

`web` プロファイルの `cordis.patch.yml` に Sarashina プロバイダと `subagent-model-selection-settings` も追加します。例は `runtime/dsh/web-profile.patch.example.yml` にあります。Web プリセットのペルソナは Sarashina のままで、worker の返信モデルとは別です。

プリセットは `~/mugi/mugi-memory` ワークスペースで使います。ペルソナはそのワークスペースの `files/misskey-social/persona.md`、`PLAYBOOK.md`、`feedback.md`、`MEMORY.md` を参照します。標準のエージェントツールはプリセット、`mugi_*` ツール、ブラウザツール、Kagi / RustXNG 検索は Web プロファイルの Host 側の担当です。ブラウザと検索の設定例は `runtime/dsh/web-profile.patch.example.yml` にあります。`mugi` プロファイルは worker 用に残し、Web のプリセットとは別のものです。Web プロファイルの Host プラグインは公開リポジトリの `plugin/` を、worker は `~/mugi/dsh-plugin` を使うため、両方を同期します。`mugi-dsh-web.service` は Misskey のトークンを環境に読み込む構成です。Web プロファイルはオーナー専用の管理画面として扱ってください。

### ユーザー専用メモリ

ユーザー本人から話し方の希望を聞いたときは、`files/misskey-social/users/<user.id>.md` に acct、host、希望する話し方を保存します。返信時はそのユーザーのファイルだけを読み、返信モデルに例外として渡します。基本の話し方は全員同じで、第三者が別のユーザーの希望を変更することはできません。形式は `social/users/README.md` にあります。

### 通知チェックの分割

6 時間ごとの通知チェックは、ランタイムが `i/notifications` を読み、通知を `notify-thread` と `notify` に分ける仕組みです。`notify-thread` は返信ツリーの根ごとのジョブで、同じ thread root の DSH セッションを再開します。`notify` はフォロー・リアクションなど単一の返信ツリーに結びつかない通知をまとめ、新しいセッションで実行します。

カーソルは `~/.local/state/mugi/notify_scan.json` に置く場所です。初回だけ `files/misskey-social/state.json` の `since` をレガシーカーソルとして読みます。1 回の通知チェックで作ったジョブは保留バッチとして記録し、すべて完了してからカーソルを進める段階です。通知ジョブが失敗したときは、そのペイロードを `~/.local/state/mugi/notify_retry.json` に退避し、`attempts` と `next_retry_at` で再投入します。上限を超えたものは `~/.local/state/mugi/notify_dead_letter.json` に退避します。worker はアイドル時にも期限の来た再試行をキューへ戻します。Webhook と通知ジョブのプロンプトは `state.json` のカーソルを更新しません。TL 巡回は全通知をスキャンしません。

### Cloudflare Worker をなくした理由

常時起動しているマシンがあるため、Webhook をそこで直接受ける方が構成を減らせます。Worker が行っていた処理のうち、secret の検証・相互フォローと日次上限は receiver に、👀 ACK と thread root 解決は worker に移植しました。reaction は stream-plugin が streaming で受信し、切断中は 6 時間ごとの通知チェックで `i/notifications` から補完します。

### 検索（Kagi 優先 → RustXNG）

`mugi` プロファイルと `web` プロファイルには、`dsh-web-search` の `chain` プロバイダを入れています。Kagi Search を先に引き、失敗・0件・結果不足（`minResults` 未満）のときだけ RustXNG にフォールバックします。`web_search` はこのチェーンを使い、`web_fetch` は HTTP のままです。

- `dsh-web-search`: `https://github.com/lqvp/dsh-web-search` のプラグインです。npm の同名パッケージ `dsh-web-search` は別物なので、`github:lqvp/dsh-web-search` またはローカルのパスを指定して入れます。`dsh.profile.bundles` にも追加します。
- `dsh-rustxng`: RustXNG をチェーンのバックエンドとして使います。`webSearch.autoSelect` は `false` にし、`web.searchProvider: chain` を維持します。`rustxng_search` ツールは有効のままです。
- `dsh-web-search` の設定: `chain.order: kagi,rustxng`、`chain.minResults: 3`、`kagi.apiKeyEnv: KAGI_SEARCH_API_KEY`、`rustxng.baseUrl` は自分の RustXNG の URL にします。`web.searchProvider` は `chain`、`fetchProvider` は `http` です。
- Kagi のキー: `mugi` プロファイルは headless で credentials サービスが無効になるため、`~/.config/mugi/dsh.env` の `KAGI_SEARCH_API_KEY` を使います。`web` プロファイルは `$DSH_HOME/.credentials.yaml` の `refs.KAGI_SEARCH_API_KEY` を使います。キーを更新するときは両方を合わせます。
- 反映: `~/.config/mugi/dsh.env` を変更したときは、health の `queued` / `running` が 0 であることを確認して `mugi-worker.service` を再起動します。`web` プロファイルは `mugi-dsh-web.service` の再起動後に反映されます。
- 課金: Kagi 優先なので、通常の `web_search` は1回 $0.012 課金されます。Kagi が失敗・0件・3件未満のときは RustXNG も試し、最終的に条件を満たした1つのバックエンドの結果だけを返します（結果は混ぜません）。
- プロンプト: worker が渡す共通プロンプト（`ts-runtime/src/prompts.json` と `runtime/mugi_runtime/prompts.py`）で、`web_search` は Kagi 優先→RustXNG フォールバック、`rustxng_search` / `rustxng_status` は RustXNG 直結だとむぎに伝えます。検索手段を聞かれたときは「Kagi と RustXNG を使っている」程度にとどめ、内部ツール名は出さないようにします。

設定例は `runtime/dsh/mugi-profile.patch.example.yml` と `runtime/dsh/web-profile.patch.example.yml` にあります。`dsh-rustxng` 0.5.5 のマニフェストは `profiles: ['web']` ですが、DSH 0.3.0-rc.2 の headless `mugi` プロファイルで `web_search` が動くことを確認しています（2026-12-24）。`dsh-web-search` のマニフェストも `profiles: ['web']` と宣言していますが、DSH 0.3.0-rc.2 の `mugi` プロファイルで Kagi 経由の検索を確認しています（2026-12-26）。

### PowerContext（共有の長期記憶）

むぎの `mugi` プロファイルと `web` プロファイルには、PowerContext の DSH プラグインを入れています。PowerContext は共有の長期記憶で、既存の `mugi-memory` のルールと事実を `Atomic Memory` として登録し、むぎは `mcp__powercontext__*` ツールと自動想起から参照します。

- **Server**: 実行ホストの `~/.config/powercontext/server.env`（600）で `127.0.0.1:8000`、SQLite、MCP 有効、access mode は disabled にしています。systemd user unit は `powercontext.service` です。導入手順は次のとおりです。

```sh
export PATH="$HOME/.local/bin:$PATH"
cd ~/mugi/powercontext
uv tool install --force ".[cli,server]"
powercontext config validate --env-file ~/.config/powercontext/server.env
powercontext service install --env-file ~/.config/powercontext/server.env
powercontext service status
```

- **プラグイン**: リポジトリの `integrations/dsh/plugins/powercontext` を `dsh plugin --profile mugi add` と `dsh plugin --profile web add` で入れます。プラグインは `skills` と `commands` を注入するため、`mugi` プロファイルでは `skill` と `commands` を `disabled: false` にします。`mugi` の設定は `capturePrompts: false`（Misskey の入力を自動で Source にしない）、`web` の設定は `ownerLocal: true` です。`mugi` プロファイルへの変更は次のジョブから反映され、`web` プロファイルは `mugi-dsh-web.service` の再起動が必要です。
- **Scope**: `~/mugi/mugi-memory` の絶対パスの SHA-256 を `dsh/workspace` の binding key にし、専用 Scope へ結びつけます。新しい Scope は `powercontext scope create --title ... --summary ... --idempotency-key ...` で作り、`powercontext scope binding set <scope_id> --integration dsh --kind workspace --external-id <hash>` で登録します。メンテナンス用の worktree は別の cwd なので Default Scope に解決されます。
- **既存記憶の登録**: `runtime/mugi_runtime/powercontext_sync.py` が `MEMORY.md`、`files/misskey-social/{persona,PLAYBOOK,feedback}.md`、`repos/*.md`、`services/*.md` を読み、1 ルール 1 件の Atomic Memory として登録します。`users/`、`diary/`、状態 JSON、`export/`、`_archive/`、`sandbox/` は読みません。実行例は次のとおりです。

```sh
cd ~/mugi/runtime
PYTHONPATH=. python3 -m mugi_runtime.powercontext_sync --memory-dir ~/mugi/mugi-memory --scope-id <scope_id> --update
```

- **むぎの利用**: むぎは過去の共有判断を `search_memory` や自動想起で確認します。通常ジョブは `--approval-policy never` で動くため、`remember_memory` などの変更系ツールは承認されず拒否されます。共有ルールは従来どおり `files/misskey-social/feedback.md` と `mugi-memory` のファイルに書き、個人の話し方の希望は `files/misskey-social/users/<user.id>.md` に置きます。PowerContext に秘密情報や個人の希望を入れません。
- **注意**: Server は loopback で待ち受け、access mode は disabled です。別ホストから共有する場合は認証付きの到達経路が必要です。生成・埋め込み API は未設定なので、自動抽出は動きません。Source の自動記録は `mugi` では無効、`web` では有効です。

### 追いリプのまとめ

webhook のプロンプトは返信直前に `mugi_notifs`（limit 30）と `mugi_thread` でトリガーノートのスレッドを再読し、作業中に届いた追いリプを同じ返信にまとめるよう指示しています。1 スレッド 1 リプとし、`files/misskey-social/state.json` や ledger で処理済みのノートには返信しません。並列の再読・検索には `subagent` / `subagent_fork` を使えます（`mugi` プロファイルで有効です）。同じ thread root のジョブは同じ DSH セッションを再開します。

### モデルと effort

`mugi` プロファイルの `agent-default-model.reasoningEffort` は `medium` です。Fireworks のこのモデルは `off` / `low` / `medium` / `high` / `max` に対応しています。日常の返信には `medium`、複雑な調査には `high` が目安です。`max` は Bot の定型返信には過剰なので使いません。

### ブラウザ

`mugi` プロファイルには DSH の実験的プラグイン `@deepseek-ai/dsh-browser-use` と `@deepseek-ai/dsh-experimental-browser-use-playwright-mcp` を入れています。Playwright MCP の `mcp__playwright-mcp__*` ツールで Chromium を操作します。プロファイル例は `dsh/mugi-profile.package.example.json` と `dsh/mugi-profile.patch.example.yml` です。`web` プロファイルにも同じブラウザプラグインを入れています。例は `runtime/dsh/web-profile.patch.example.yml` にあります。

Chromium は Playwright で用意します。例: `cd <profile> && node node_modules/playwright/cli.js install chromium`。ページのスナップショットは `.playwright-mcp/` に出力されるので、`mugi-memory` の `.gitignore` で除外しています。ブラウザの利用ルールは実行プロンプトのブラウザ規則にあります。

### リアクション

返信時は runtime の `👀` ACK を `mugi_react` で内容に合うリアクションに付け替えます。`mugi_react` は `👀` を自動で外します。カスタム絵文字を基本にし、`mugi_emoji` で実在する名前を探すとよいです。同じ相手へのリアクションのクールダウンは 45 分で、自分の `👀` を差し替えるときは例外です。選び方と回数制限は `mugi-memory` の `files/misskey-social/PLAYBOOK.md` にあります。

### 返答モデル

むぎの思考・ツール操作・投稿は DeepSeek のままです。Misskey に返信するときの最終文面だけ、`subagent` ツールで返信モデルに書かせます。最初に使うのは Sakura AI Engine の `preview/DeepSeek-V4.1-Flash-1017`（provider `sakura`、`reasoning_effort` は `off`）です。失敗したときは同じ provider の `gpt-oss-120b`（`reasoning_effort` は `low`）、`preview/gemma-4-31B-it`（`reasoning_effort` は `off`）の順に切り替えます。それでも失敗したときは、従来の Fireworks の GLM-5.3（`accounts/fireworks/models/glm-5p3`）、`amd-radeon` の `Gemma-4-31B-IT`、`tokenharbor` の `glm-5.3` に順に切り替えます。メインエージェントが事実を確認してから `mugi_note` で投稿します。どれも失敗したときに、黙って DeepSeek の文面へ切り替えないようプロンプトで指示しています。

返信モデルには読者、事実、むぎの今の気持ち、`files/misskey-social/persona.md` の「文面生成モデル向けボイスカード」、そのユーザーのユーザー専用メモリ（`files/misskey-social/users/<user.id>.md`）に保存された話し方の希望を伝えます。基本は全員同じむぎの声で、オーナーかどうかで敬語・口調を変えません。ユーザー本人が話し方を指定した場合だけ、そのユーザーへの返信で例外として使います。事実・名前・数字・約束は変えないよう指示します。

`mugi` プロファイルには `llm-pi-ai-sakura`、`llm-pi-ai-fireworks-glm`、`llm-pi-ai-amd-radeon`、`llm-pi-ai-sarashina`、`llm-pi-ai-tokenharbor` の各プロバイダ、`subagent-model-selection-settings`、`tool-subagent` の `modelSelection: true` を入れています。`subagent-model-selection-settings` の `allowedModels` には Sakura の `preview/DeepSeek-V4.1-Flash-1017` / `gpt-oss-120b` / `preview/gemma-4-31B-it` / `preview/Qwen3.6-35B-A3B`、Fireworks の GLM-5.3、AMD の `Gemma-4-31B-IT`、tokenharbor の `glm-5.3` / `deepseek-v4.1-flash-1214` を登録します。`SAKURA_AI_ENGINE_API_KEY`、`FIREWORKS_API_KEY`、`AMD_RADEON_API_KEY`、`SARASHINA_API_KEY`、`TOKENHARBOR_API_KEY` は実行環境の `~/.config/mugi/dsh.env` に置きます。プロファイル例は `dsh/mugi-profile.patch.example.yml` です。

返信するかリアクションだけにするかは、むぎが会話の流れで自分で判断します。メンション・質問・依頼・報告には原則リプライで返します。単なる相づちやお礼、絵文字だけの返事、会話を締める一言は、返信せず `mugi_react` でリアクションだけにして、返信モデルと `mugi_note` を使わないことがあります。リアクションだけの対応も `ledger.json` に記録される対象です。

### 改善パネルの反映（2026-12-24）

- `wander_check` は `run: true` と `suggested_mode`（social/explore/create/diary）、`curiosity_path`、`diary_path`、`sandbox_dir`、`soft_budget` を返します。`preflight.run_wander` にも `run` の補完を入れ、実スクリプトを通す回帰テストを追加しました。
- ジョブは `priority` で `webhook` を最優先にします。`worker` は返信ジョブの完了を先に確定し、memory 同期の失敗は `sync_status` / `sync_error` に記録してアイドル時に再試行します。通知の再試行は `attempts` / `next_retry_at` / dead letter で管理します。
- プラグインはトークン DLP、アップロード許可パス、返信の公開範囲クランプ、メンション上限、日次ノート上限、45 分クールダウン（自分の `👀` 例外）、祖先取得、未反応のソフト指標、ロックと 2 段階予約、コンパクト JSON、5xx リトライを実装しました。フォローはオーナーが現在の会話で明示的に許可したときだけ `force=true` で実行します。
- `/health` に `worker_alive`、`oldest_queued_age_sec`、`last_wander_queued_at`、`retry_queue_len`、`dead_letter_len`、`last_sync_ok`、`sync_failed`、`wander_circuit_open`、`stream_connected`、`stream_last_event_at`、`stream_last_error_at` を追加しました。stream-plugin は 30 秒ごとに status を更新し、2 分以上更新がない場合は切断扱いです。wander は連続失敗または日次ジョブ上限で自動停止し、webhook は止めません。
- `mugi-memory` は `persona.md` を主軸に、`PLAYBOOK.md` を 39 行へスリム化し、`curiosity.md`、`diary/`、`sandbox/`、`_archive/` を整備しました。旧 `mk.py` / relay / automation / preflight は `_archive/` に退避し、`wander.json` は直近 200 件に切り詰めます。

## 再現手順

### 1. 前提

- Node.js 26 と pnpm
- DSH 0.3.0-rc.2
- uv（PowerContext の CLI と Server の導入に使う）
- Python 3.12 以上
- git、Cloudflare Tunnel または Tailscale Funnel
- Misskey の Bot トークン、Fireworks API キー（別のプロバイダでも可）
- `mugi-misskey` と `mugi-memory` の clone

`mugi-memory` は Bot の作業場所として使います。`mugi-misskey` はコードと手順のリポジトリです。

### 2. DSH のプロファイルを作る

`DSH_HOME` を `~/.local/share/mugi/dsh-home` にします。

```sh
export DSH_HOME="$HOME/.local/share/mugi/dsh-home"
dsh --profile mugi --from-default-profile headless --dump-config >/dev/null
```

`profiles/mugi/cordis.patch.yml` に、モデル、プロバイダ、人格、無効にするコマンドを設定します。雛形は `runtime/dsh/mugi-profile.patch.example.yml` にあります。API キーは `FIREWORKS_API_KEY` などの環境変数名だけを書き、値は書きません。

管理画面用に `web` プロファイルも作ります。雛形は `runtime/dsh/web-profile.patch.example.yml` にあります。`publicUrl` と `trustedHosts` は実際に公開するホスト名に合わせてください。

検索に Kagi 優先のチェーンを使う場合は、`mugi` プロファイルの `package.json` に `dsh-rustxng` と `dsh-web-search`（`github:lqvp/dsh-web-search`）を追加し、`dsh.profile.bundles` にも入れます（`runtime/dsh/mugi-profile.package.example.json`）。`cordis.patch.yml` には `runtime/dsh/mugi-profile.patch.example.yml` の `dsh-rustxng`、`dsh-web-search`、`web` を追加し、RustXNG の `baseUrl` を自分のインスタンスの URL にします。`web` プロファイルにも同じプラグインと設定を入れます。

Kagi のキーは `~/.config/mugi/dsh.env` の `KAGI_SEARCH_API_KEY` と、`web` プロファイル用の `$DSH_HOME/.credentials.yaml` の `refs.KAGI_SEARCH_API_KEY` に置きます。

Misskey 操作には `plugin/` の DSH プラグインを入れます。

```sh
cd ~/mugi/mugi-misskey
dsh plugin --profile mugi add ./plugin
dsh --profile mugi --dump-config | grep mugi-dsh-plugin
```

### 2b. PowerContext を入れる

`mugi` プロファイルと `web` プロファイルに PowerContext を入れます。Server は `uv tool install --force ".[cli,server]"` で入れ、`~/.config/powercontext/server.env` を 600 で作って `powercontext service install --env-file ...` を実行します。プラグインは `powercontext` リポジトリの `integrations/dsh/plugins/powercontext` を `dsh plugin --profile mugi add` と `dsh plugin --profile web add` で追加します。`mugi` プロファイルでは `skill` と `commands` を有効にし、`powercontext-dsh` の `capturePrompts` を `false` にします。`web` プロファイルには `ownerLocal: true` を入れます。Scope の作成と binding、既存記憶の登録は「PowerContext（共有の長期記憶）」の節を参照してください。

### 3. 環境ファイルを置く

`~/.config/mugi/` に次のファイルを 600 で置きます。

| ファイル | キー |
| --- | --- |
| `dsh.env` | `FIREWORKS_API_KEY`、`KAGI_SEARCH_API_KEY` |
| `misskey.env` | `MISSKEY_HOST`、`MISSKEY_TOKEN`、`BOT_USERNAME`、`MISSKEY_OWNER_ID`、`MISSKEY_OWNER_ACCOUNT` |
| `runtime.env` | `MUGI_HOOK_SECRET` |
| `gate.env` | `MUGI_PRIVILEGED_USERS`、`MUGI_RATE_LIMIT_EXEMPT_USERS` |

`gate.env` の 2 つの値は JSON です。形式は次のとおりです（値はダミーです）。

```sh
MUGI_PRIVILEGED_USERS={"owner-id":null,"delegated-id":"delegated.example"}
MUGI_RATE_LIMIT_EXEMPT_USERS={"exempt-id":"exempt.example"}
```

`MUGI_HOOK_SECRET` は Misskey の Webhook に設定するシークレットと同じ値にします。worker はこれらの env ファイルと `DSH_HOME` の `.credentials.yaml` / `profiles/*/` の設定を `MUGI_PRIVATE_BACKUP_DIR`（既定 `~/mugi/mugi-private-backup`）に同期します。`mugi-memory` は非公開リポジトリですが、`private/` は置きません。

### 4. ランタイムを配置する

`runtime/` を `~/mugi/runtime` にコピーします。

```sh
cd ~/mugi/runtime
python3 -m unittest discover -s tests
```

メンテナンスレーン用の worktree を初回だけ作ります。`self-improve` の worktree はブランチを作らず `--detach` で `origin/main` から作ります（実行ブランチは preflight が `origin/main` から毎回作るため）。git 2.98 では `main` が別の worktree でチェックアウトされていると `worktree add <path> main` は失敗するため、`--detach` を使います。ブランチがすでにある場合は再実行しません。

```sh
git -C ~/mugi/mugi-misskey worktree add --detach ~/mugi/worktrees/mugi-misskey-self-improve origin/main
git -C ~/mugi/mugi-memory worktree add -b chore/memory-organize ~/mugi/worktrees/mugi-memory-organize main
```

`systemd/` のユニットを `~/.config/systemd/user/` にコピーし、次のサービスとタイマーを有効にします。

```sh
cd ~/mugi/mugi-misskey
DSH_HOME=~/.local/share/mugi/dsh-home dsh plugin --profile web add ./scheduler-plugin
DSH_HOME=~/.local/share/mugi/dsh-home dsh plugin --profile web add ./stream-plugin
cd ~/mugi/runtime
systemctl --user daemon-reload
systemctl --user enable --now mugi-receiver.service mugi-worker.service mugi-dsh-web.service
systemctl --user disable --now mugi-notify.timer mugi-wander.timer
```

通知・巡回のスケジュールは `web` プロファイルの `mugi-scheduler-plugin`、WebSocket 受信は `mugi-stream-plugin` が実行します。`mugi-notify.timer` と `mugi-wander.timer` はフォールバックとして残し、通常は無効にします。既存の環境でプラグインを追加したときの再読み込みは `systemctl --user restart mugi-dsh-web.service` です。

### 5. Webhook を公開する（streaming と並行）

Cloudflare Tunnel を使う場合は、トンネルの ingress に `hook.example.com` の `/mugi` パスを `http://127.0.0.1:8787` へ向けるルールを追加します。Tailscale Funnel を使う場合は、`tailscale funnel --bg --set-path /mugi 8787` で同じパスを公開します。

Misskey の Webhook には次の値を設定します。

- URL: `https://hook.example.com/mugi/webhook`
- シークレット: `MUGI_HOOK_SECRET`
- イベント: `mention`、`reply`、`renote`、`followed`、`reaction`

`i/webhooks/test` はダミーユーザーを使うため、相互フォロー確認で 503 になることがあります。実ユーザーの mention で確認してください。

`stream-plugin` は `MISSKEY_HOST` と `MISSKEY_TOKEN` を使って `wss://{host}/streaming?i={token}` に接続します。Webhook と streaming の同じイベントは `webhook:<item>` の dedupe key で二重登録を防ぎます。並行運用が安定したあと、Cloudflare Tunnel の `/mugi` ingress、`MUGI_HOOK_SECRET`、`mugi-receiver.service` を停止する計画です。`/health` は receiver が提供しているため、停止前に stream-plugin か別の localhost サービスへ移します。

### 6. 通知の開始位置を決める

`files/misskey-social/state.json` の `since` を開始時点の通知 ID に進めます。古い通知を再処理しない場合は開始直前の最新通知 ID、処理したい通知がある場合はその手前の ID を使います。

### 7. 管理画面を tailnet 内に公開する

DSH の `web` プロファイルは Tailscale Serve で tailnet 内だけに公開します。`/mugi` は Misskey の Webhook を受けるため Tailscale Funnel のまま残します。

```sh
tailscale serve --https 8443 --bg --set-path / http://127.0.0.1:3080
tailscale funnel --bg --set-path /mugi 8787
```

管理画面は `https://<host>:8443/` です。`/mugi` は `https://<host>/mugi` のままです。ログイン用の token 付き URL は、サービスのログに出ます。

```sh
journalctl --user -u mugi-dsh-web.service -n 20 --no-pager | grep 'dsh web:'
```

token はサービスを再起動すると変わります。

## バックアップ

- `mugi-misskey` は、ランタイムのコード、systemd ユニット、DSH のプロファイル例、この手順書のバックアップです。
- `mugi-memory` は Bot の記憶です。worker が実行のたびに commit / push します。
- `MUGI_PRIVATE_BACKUP_DIR` には機密情報のバックアップを置きます。`env/` には `~/.config/mugi/*.env`、`dsh/` には `DSH_HOME/.credentials.yaml` と `profiles/*/` の設定が入ります。ディレクトリは 700、ファイルは 600 です。`mugi-misskey` には実値を置きません。

### private の復元

`private/` は `mugi-memory` の現在の作業ツリーに含めません。`MUGI_PRIVATE_BACKUP_DIR`（既定 `~/mugi/mugi-private-backup`）に 700/600 で保存します。過去履歴に残っている場合でも、現在の clone には含まれません。バックアップはローカルにあるため、必要なら別のディスクやリポジトリにも保管します。

1. バックアップから戻す場合:
   - `MUGI_PRIVATE_BACKUP_DIR/env/*.env` を `~/.config/mugi/` にコピーします。
   - `MUGI_PRIVATE_BACKUP_DIR/dsh/credentials.yaml` を `DSH_HOME/.credentials.yaml` にコピーします。
   - `MUGI_PRIVATE_BACKUP_DIR/dsh/` の設定と `profiles/<name>/` を `DSH_HOME/` にコピーします。
   - ファイルの所有者とパーミッション（600）を確認します。
2. 履歴から戻す場合:
   - `git -C ~/mugi/mugi-memory log --all -- private` でコミットを探します。
   - `git -C ~/mugi/mugi-memory checkout <commit> -- private` で取り出します。
   - 必要なファイルを元の場所へコピーし、`git -C ~/mugi/mugi-memory rm -r private` で作業ツリーから外します。
3. 復元後は `mugi-receiver` と `mugi-worker` を再起動し、health を確認します。

## Webhook と streaming の並行運用

Webhook 受信と streaming 受信は、同じ preflight・gate・dedupe・SQLite キューを共有します。`stream-plugin` は Web ホストの常駐プラグインとして `main` チャンネルを購読し、Webhook が届かない `reaction` も `notification` から拾います。streaming は再送がないため、接続時に `notify-catchup` を10分レート制限で実行し、既存の `notify` ポーリング（6時間ごと）も catch-up として残します。

`stream-plugin` を導入しても、worker、キュー、優先度、memory sync、メンテナンスレーンは Python の runtime に残します。これらを Web ホストのプラグインへ移すと、テスト済みの処理を JavaScript で作り直すことになり、Web ホストの再起動が Bot の実行全体に影響します。DSH の `ctx.sessionController` には `create` / `prompt` があるため、将来すべてをプラグインに寄せることは可能ですが、まずはイベント受信だけをプラグイン化し、webhook と並行運用して安定性を確認します。

並行運用が安定したら、次の順で webhook を止めます。

1. `stream_connected` と `stream_last_event_at` を監視し、通知の取りこぼしがないことを確認する
2. Cloudflare Tunnel の `/mugi` ingress と `MUGI_HOOK_SECRET` を停止する
3. `/health` の移設先を決めてから `mugi-receiver.service` を停止する

## データの retention

`scheduler-plugin` が毎日 03:00 JST に `python3 -m mugi_runtime.cli prune` を実行します。`done` ジョブは 30 日、`failed` ジョブは 90 日、`fixed_replies` と日次カウントは 30 日、`reports/*.md` は 30 日を過ぎたものを削除します。`sync_status = 'failed'` のジョブは memory sync の再試行対象なので残します。日数は `MUGI_RETENTION_DONE_DAYS`、`MUGI_RETENTION_FAILED_DAYS`、`MUGI_RETENTION_REPORT_DAYS` で変えられます。

## 制約

- DM（`specified`）で届いたメンション・返信・引用は、オーナーを除き LLM を通さず固定文 `すみません、DMでは反応できません。` を返します。非オーナーの固定返信は1ユーザー1日3回まで（`MUGI_FIXED_REPLY_DAILY_LIMIT`）で、上限超過分は固定文も送らず LLM もリアクションも実行しません。`specified` の reaction / follow は固定文も送らず、エージェントにも渡しません。オーナー（`MISSKEY_OWNER_ID` と `actor_id` が一致するユーザー）の specified は通常の LLM 処理に通します。固定拒否は相互フォロー確認より前に動くため、オーナー以外の非相互ユーザーにも返ります。
- reaction は Webhook では届かないため、stream-plugin が接続しているときは streaming で処理し、切断中は 6 時間ごとの通知チェックまで遅れます。
- 結果が不明な失敗は自動再試行しません。通知ジョブの失敗は `notify_retry.json` に退避して次の通知チェックで再投入します。Webhook の失敗は 6 時間ごとの通知チェックで取りこぼしを拾います。
- worker は 1 プロセスで、キューを直列に処理します。
- Webhook のメンション・返信・引用と通知チェックの `notify-thread` は返信ツリー単位のセッションを使います。非スレッド通知、TL 巡回、フォローやリアクションの Webhook は単一の返信ツリーに結びつかないため、新しいセッションで実行します。
- セッション対応表は TTL と件数で整理します。DSH のセッション本体のコンパクションは DSH に任せます。

## 参考

- [ランタイムの README](../runtime/README.md)
- [Devin 時代の資料（アーカイブ）](../_archive/README.md)
- [Devin 時代のセットアップ](../_archive/docs/setup-with-devin.md)
- [Automation のプロンプトと preflight](../_archive/automations/README.md)
