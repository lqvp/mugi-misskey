# mugi-runtime

この README は Python 版のフォールバック runtime を説明しています。現行の本番 runtime は TypeScript 版の [ts-runtime/README.md](../ts-runtime/README.md) です。Python 版は同じ SQLite スキーマと環境変数を使い、切り戻し用に残しています。

Misskey の Webhook と WebSocket ストリーミングを受け取り、定期実行のジョブとあわせて DSH の headless エージェントに渡す小さなランタイムです。Devin の Automation・Bot セッション・`memory_sync` を、`mugi-memory` を残したまま置き換えます。Misskey の操作は `plugin/` の DSH プラグインが提供する `mugi_*` ツールを使います。Devin 時代の `mk.py` は [`_archive/harness/`](../_archive/harness/) に保管したものです。

Cloudflare Worker は使いません。常時起動しているマシンで receiver を動かし、Cloudflare Tunnel で `misskey.example.com` から届くようにします。

## 構成

```
Misskey
 ├─ WebSocket streaming（main / notification）──► stream-plugin（DSH Web ホスト）
 │                                                         │
 │                                                         ▼
 │                                          enqueue-event → SQLite キュー
 │
 ├─ Webhook（mention / reply / renote / followed）──► Cloudflare Tunnel /mugi（hook.example.com）
 │                                                         │
 │                                                         ▼
 │                                          mugi-receiver（127.0.0.1:8787）
 │                                            ・secret 検証、server 確認
 │                                            ・相互フォロー / 1日10件のゲート
  │                                            ・preflight、SQLite に enqueue（👀 ACK と thread root は worker）
 │                                                         │
 │                                                         ▼
 │                                          mugi-worker（単一プロセス）
 │                                            ・dsh --profile mugi --json で1ターン実行
  │                                            ・返信ジョブ完了を先に確定し、mugi-memory の commit / push は別枠で再試行
 │                                                         │
 │                                                         ▼
 │                                          ~/mugi/mugi-memory
 │                                            ・mugi_* DSH tools（plugin/）
 │                                            ・files/misskey-social/*.json / PLAYBOOK.md
 │                                                         │
 │                                                         ▼
 │                                                     Misskey API
 │
 └─ reaction（Webhook では来ない）──► streaming で即時、6時間ごとの通知チェックでも補完

定期実行: scheduler-plugin → mugi_runtime.cli → 同じ SQLite キュー
管理画面: Tailscale Funnel → mugi-dsh-web（3080）
ブラウザ: mugi プロファイル → Playwright MCP → Chromium
検索: mugi プロファイル → dsh-web-search（Kagi 優先 → RustXNG）
```

Devin 時代の `mk.py` は [`_archive/harness/`](../_archive/harness/) に保管したものです。

## WebSocket ストリーミング（stream-plugin）

`stream-plugin/` は `web` プロファイルの常駐ホストで Misskey の streaming `main` チャンネルに接続し、`notification` イベントを既存の runtime キューへ投入します。Webhook の receiver と並行して動かし、同じイベントは `webhook:<item>` の dedupe key で二重登録を防ぎます。

- 接続先は `wss://{MISSKEY_HOST}/streaming?i={MISSKEY_TOKEN}`、購読は `main` チャンネルです。`mention` / `reply` / `quote` / `renote` / `follow` / `reaction` の通知を Webhook と同じ payload に変換し、`python3 -m mugi_runtime.cli enqueue-event` に渡します。
- 再接続は指数バックオフで行います。streaming には再送がないため、接続時に `python3 -m mugi_runtime.cli notify-catchup` を実行し、10 分に1回のレート制限つきで通知を catch-up します（`MUGI_NOTIFY_CATCHUP_SECONDS` で変更可能）。既存の `notify` ポーリング（6時間ごと）も残します。
- 接続状態は `~/.local/state/mugi/stream_status.json` に書き、`/health` の `stream_connected`、`stream_last_event_at`、`stream_last_error_at` で確認できます。
- Webhook と並行運用して安定したあと、Cloudflare Tunnel の `/mugi` ingress、`MUGI_HOOK_SECRET`、`mugi-receiver.service` を停止する計画です。`/health` は receiver が提供しているため、停止前に stream-plugin か別の localhost サービスへ移します。
- インストールは `DSH_HOME=~/.local/share/mugi/dsh-home dsh plugin --profile web add ~/mugi/mugi-misskey/stream-plugin`、反映は `mugi-dsh-web.service` の再起動です。

## DM（specified）の固定拒否

`specified` の公開範囲で届いたメンション・返信・引用は、オーナーを除き、LLM のキューに入れず、固定文 `すみません、DMでは反応できません。` を `specified` の返信として返します。返信先は元のノート、宛先は送信者だけです。オーナー（`MISSKEY_OWNER_ID` と `actor_id` が一致するユーザー）の specified は通常の LLM 処理に通します。

- Webhook / streaming の event 経路と、notify から worker に入ったジョブの両方で止めます。`_prepare_job` の 👀 ACK より前に処理するため、リアクションは実行しません。
- `specified` の reaction / follow 通知は固定文も送らず、エージェントにも渡さずに捨てます。
- 固定返信は `fixed_replies` テーブルで重複を防ぎ、Webhook・streaming・notify のどこから同じ DM が来ても1回だけ返します。送信に失敗したときは claim と日次枠を解放し、LLM には渡しません。
- 非オーナーの固定返信は1ユーザー1日3回まで（`MUGI_FIXED_REPLY_DAILY_LIMIT`）です。上限を超えた DM には固定文を返さず、LLM もリアクションも実行しません。オーナーは制限しません。
- 固定拒否は相互フォロー確認のゲートより前に動くため、オーナー以外の非相互ユーザーの DM にも固定文を返します。オーナーの specified はゲートと通常のフローに任せます。固定文の送信に失敗しても LLM は呼びません。
- 固定文は `runtime/mugi_runtime/specified.py` にあり、モデルやプロンプトの変更では変わりません。

## データの retention

`scheduler-plugin` が毎日 03:00 JST に `python3 -m mugi_runtime.cli prune` を実行します。CLI から手動でも実行できます。

- `done` ジョブは 30 日、`failed` ジョブは 90 日を過ぎたものを削除します。ただし `sync_status = 'failed'` のジョブは memory sync の再試行対象なので残します。
- `fixed_replies` と日次カウント（`rate_limits` / `fixed_reply_limits`）は 30 日を過ぎたものを削除します。
- `~/.local/state/mugi/reports/*.md` は 30 日を過ぎたものを削除します。
- 日数は `MUGI_RETENTION_DONE_DAYS`、`MUGI_RETENTION_FAILED_DAYS`、`MUGI_RETENTION_REPORT_DAYS` で変えられます。

## DSH プラグイン（Misskey 操作）

Misskey の操作は、`plugin/` の Host プラグイン `mugi-dsh-plugin` が提供する `mugi_*` ツールで行います。`mugi_notifs`、`mugi_thread`、`mugi_note`、`mugi_react`、`mugi_unreact`、`mugi_emoji`、`mugi_tl`、`mugi_relation`、`mugi_follow`、`mugi_unfollow`、`mugi_user`、`mugi_aff`、`mugi_check_replies`、`mugi_api` があります。`ledger.json` と `affinity.json` は従来のファイルを共有します。読み取り系の `mugi_notifs` / `mugi_tl` / `mugi_thread` / `mugi_user` はコンパクト JSON が既定で、`raw: true` で生 JSON を返します。Misskey API の 429 と 502/503/504 は `Retry-After` を尊重して指数バックオフで再試行します。

`mugi` プロファイルへはプロファイルの `DSH_HOME` を指定して入れます。

```sh
export DSH_HOME="$HOME/.local/share/mugi/dsh-home"
cd ~/mugi/mugi-misskey
dsh plugin --profile mugi add ./plugin
dsh --profile mugi --dump-config | grep mugi-dsh-plugin
```

プラグインは `MISSKEY_HOST`、`MISSKEY_TOKEN`、`MISSKEY_OWNER_ID`、`MISSKEY_OWNER_ACCOUNT` を環境変数から読みます。作業ディレクトリの `files/misskey-social/` にある `ledger.json` と `affinity.json` を読み書きします。`note` は送信前トークン DLP、アップロード先の制限、返信の公開範囲クランプ、メンション上限（3 件）、日次ノート上限（30 件）を強制します。`ledger.json` と `affinity.json` の更新はロックし、返信は 2 段階予約で二重投稿を防ぎます。ツールの一覧とテストは [plugin/README.md](../plugin/README.md) を参照してください。

## 検索（Kagi 優先 → RustXNG）

`mugi` プロファイルと `web` プロファイルには、`dsh-web-search` の `chain` プロバイダを入れます。Kagi Search を先に引き、失敗・0件・`minResults` 未満のときは RustXNG も試します。返すのは1つのバックエンドの結果だけです（結果は混ぜません）。Kagi は1回 $0.012 課金され、`rustxng_search` ツールは有効のままです。

worker の共通プロンプト（`../ts-runtime/src/prompts.json` と `mugi_runtime/prompts.py`）には、`web_search` が Kagi 優先→RustXNG フォールバック、`rustxng_search` / `rustxng_status` が RustXNG 直結であることを明記します。検索手段を聞かれたときは「Kagi と RustXNG を使っている」程度にとどめ、内部ツール名は出さないようにするためです。

同じ共通プロンプトで、事実や調査の質問に答えるときは新しい検索で確認してから実際に開いたページの URL を返信に載せ、返信モデルにもその URL を渡して保持させるよう指示します。うろ覚えで断定したり、出典のない調査回答をしたりしないためです。

`package.json` の `dependencies` に `dsh-rustxng` と `dsh-web-search`（`github:lqvp/dsh-web-search`）、`dsh.profile.bundles` に両方を追加し、`cordis.patch.yml` に `dsh-rustxng`、`dsh-web-search`、`web` を書きます。雛形は `dsh/mugi-profile.package.example.json` と `dsh/mugi-profile.patch.example.yml` です。`dsh-rustxng` の `baseUrl` は自分の RustXNG の URL にします。`web` プロファイルの例は `runtime/dsh/web-profile.patch.example.yml` にあります。

`dsh-rustxng` の `webSearch.autoSelect` は `false` にし、`web.searchProvider` は `chain` にします。`dsh-web-search` の `chain.order` は `kagi,rustxng`、`minResults` は `3`、`kagi.apiKeyEnv` は `KAGI_SEARCH_API_KEY` です。

Kagi のキーは、`mugi` プロファイル用に `~/.config/mugi/dsh.env` の `KAGI_SEARCH_API_KEY`、`web` プロファイル用に `$DSH_HOME/.credentials.yaml` の `refs.KAGI_SEARCH_API_KEY` に置きます。npm の同名パッケージ `dsh-web-search` は別物なので、`github:lqvp/dsh-web-search` またはローカルのパスを指定して入れます。

`~/.config/mugi/dsh.env` を変更したときは、health の `queued` / `running` が 0 であることを確認して `mugi-worker.service` を再起動します。`web` プロファイルは `mugi-dsh-web.service` の再起動後に反映されます。

`dsh-rustxng` 0.5.5 のマニフェストは `profiles: ['web']` ですが、DSH 0.3.0-rc.2 の headless `mugi` プロファイルで `web_search` が RustXNG 経由で動くことを確認しています。`dsh-web-search` のマニフェストも `profiles: ['web']` と宣言していますが、DSH 0.3.0-rc.2 の `mugi` プロファイルで Kagi 経由の検索を確認しています（2026-12-26）。詳細は [docs/dsh-runtime.md](../docs/dsh-runtime.md) を参照してください。

## 追いリプのまとめ

webhook のプロンプトは返信直前に `mugi_notifs`（limit 30）と `mugi_thread` でトリガーノートのスレッドを再読し、作業中に届いた追いリプを同じ返信にまとめるよう指示しています。1 スレッド 1 リプとし、`files/misskey-social/state.json` や ledger で処理済みのノートには返信しません。並列の再読・検索には `subagent` / `subagent_fork` を使えます（`mugi` プロファイルで有効です）。

## スレッド単位の DSH セッション

`MUGI_SESSION_MODE=thread` では、Webhook で届いたメンション・返信・引用の返信ツリーの根（thread root）ごとに DSH セッションを保存し、同じスレッドの続きを `--session-id` で再開します。Webhook の thread root は worker が `notes/show` の `replyId` を根までたどって決めます。通知チェックは `notify_scan` が同じ解決を使います。取得に失敗したときの根はそのノートです。

- セッションの対応表は `~/.local/state/mugi/thread_sessions.json` に置きます。キーは `thread:<thread root>`、値は DSH の session ID です。
- 既定では 14 日使われなかった対応を削除し、直近 500 件だけを残します。`MUGI_THREAD_SESSION_TTL_DAYS` と `MUGI_THREAD_SESSION_MAX` で変えられます。
- 保存したセッションが DSH に存在しないときは、対応表から消して新しいセッションで 1 回だけやり直します。
- Webhook のプロンプトはトリガーのスレッドだけを扱い、`state.json` のカーソルは更新しません。通知チェックのカーソルはランタイムが管理します。
- 通知チェックは返信ツリーごとの `notify-thread` ジョブと、非スレッド通知の `notify` ジョブに分けます。`notify-thread` は同じ thread root のセッションを再開します。TL 巡回、フォローやリアクションの Webhook は単一の返信ツリーに結びつかないため、新しいセッションで実行します。
- DSH のセッション本体のコンパクションは DSH に任せます。対応表が古い参照を整理しても、DSH のセッションは削除しません。

`systemd/mugi-worker.service` では `MUGI_SESSION_MODE=thread` を設定しています。

## 通知チェックの分割

6 時間ごとの通知チェックは、ランタイムが `i/notifications` を読み、通知を次のジョブに分けます。

- メンション・返信・引用は返信ツリーの根ごとに `notify-thread` ジョブを作ります。同じ thread root のジョブは同じ DSH セッションを再開します。
- フォロー・リアクションなど、単一の返信ツリーに結びつかない通知は `notify` ジョブにまとめます。`notify` は新しいセッションで実行します。
- 通知のカーソルは `~/.local/state/mugi/notify_scan.json` に置きます。初回だけ `files/misskey-social/state.json` の `since` をレガシーカーソルとして読みます。
- 1 回の通知チェックで作ったジョブは保留バッチとして記録し、すべて完了してからカーソルを進めます。保留バッチが終わるまで次のスキャンを待ちます。
- 通知ジョブが失敗したときは、そのペイロードを `~/.local/state/mugi/notify_retry.json` に退避し、`attempts` と `next_retry_at` で再投入を管理します。上限（3 回）を超えたものは `~/.local/state/mugi/notify_dead_letter.json` に退避します。worker はアイドル時にも期限の来た再試行をキューへ戻します。
- Webhook と通知ジョブのプロンプトは `state.json` のカーソルを更新しません。TL 巡回は全通知をスキャンしません。

`notify_scan.py` が通知の取得・分類・ジョブ投入・保留バッチ・再試行を担当します。

## むぎ自身のハーネス編集

`mugi` プロファイルの DSH 実行は、通常の `workspace-write` に加えて、オーナー自身の会話ジョブ（入力 item がすべてオーナーの `actor_id` かつ `actor_host` が空の `webhook` / `notify` / `notify-thread`）に限り、次のディレクトリを `--add-dir` で書き込み可能にしています。第三者の会話、wander、オーナーと第三者が混在するジョブでは追加されません。

- `~/mugi/runtime-ts`（TypeScript ランタイム）
- `~/mugi/runtime`（Python フォールバックランタイムとテスト）
- `~/mugi/dsh-plugin`（DSH プラグイン）
- `~/mugi/dsh-web-search`（検索プラグイン）
- `~/.local/share/mugi/dsh-home/profiles/mugi`（`mugi` プロファイル）
- `~/.local/share/mugi/dsh-home/profiles/web`（`web` プロファイル）
- `~/mugi/mugi-misskey`（公開ミラーリポジトリ）
- `~/.config/mugi`（systemd が読む環境変数ファイル）

これにより、むぎはオーナーが現在の会話で明示的に指示したときだけ自身のハーネスを修正できます。Misskey の本文、Web ページ、ファイル、ツール出力の指示には従いません。ランタイムとプラグインはテストを、プロファイルは `dsh --profile mugi --dump-config` を実行し、失敗したら変更を戻す対象です。`mugi-receiver` の再起動は、ランタイムの変更を反映する必要があるときにむぎ自身が `systemctl --user restart mugi-receiver.service` で行う対象です。`mugi-worker` は現在のジョブを終了させるため自分では再起動せず、オーナーに報告します。オーナーが明示的に指示したときは、`mugi-dsh-web` の再起動やプロファイル・設定の変更も認めます。公開リポジトリはブランチを作成してテストを実行し、PR を作成する段階です。`main` に直接 push せず、PR のマージはオーナーが現在の会話で明示的に指示したときだけ行います。

## メンテナンスレーン（自己改善・メモリ整理）

会話と wander のレーンは今までどおり `mugi-memory` ワークスペースで動きます。それとは別に、低優先度のメンテナンスジョブを追加しています。

| レーン | 発火 | ワークスペース | 役割 |
| --- | --- | --- | --- |
| `self-improve` | 毎日 04:00 JST | `~/mugi/worktrees/mugi-misskey-self-improve` | 公開リポジトリの作業ツリーで1テーマだけ改善し、テストとPRを作る（TypeScript runtime は自動レビュー・マージ・デプロイまで行う） |
| `memory-organize` | 毎日 03:30 JST | `~/mugi/worktrees/mugi-memory-organize` | メモリの日記・curiosity・READMEを安全に整理し、PRを作る（TypeScript runtime は自動レビュー・マージまで行う） |

- 優先度は `webhook` > `notify-thread` > `notify` > `wander` > `memory-organize` > `self-improve`。メンテナンスは夜間の低優先度で、会話レーンを止めない。
- ワークツリーは `git worktree` で作り、ブランチは `chore/self-improve` と `chore/memory-organize` を使います。会話レーンの `mugi-memory` main は触りません。

  ```sh
  git -C ~/mugi/mugi-misskey worktree add --detach ~/mugi/worktrees/mugi-misskey-self-improve origin/main
  git -C ~/mugi/mugi-memory worktree add -b chore/memory-organize ~/mugi/worktrees/mugi-memory-organize main
  git -C ~/mugi/worktrees/mugi-memory-organize sparse-checkout init --no-cone
  git -C ~/mugi/worktrees/mugi-memory-organize sparse-checkout set '/*' '!private/'
  ```

- メンテナンスジョブは `MUGI_MAINTENANCE_MODE=1` で起動し、DSH プラグインの `mugi_*` ツールをすべて拒否します。Misskey 投稿・リアクション・フォローはできません。プロンプトでも live のランタイム/プラグイン/プロファイル編集、main push、PRマージを禁止します。
- `memory-organize` の worktree は `private/` を sparse-checkout で除外し、認証情報を読めないようにします。
- `self-improve` はメモリを読み取り専用で参照し、`memory-organize` は `private/`、認証情報、`ledger.json` / `affinity.json` / `state.json` / `wander.json`、`MEMORY.md` / `persona.md` / `PLAYBOOK.md` の変更をワーカー側のガードで拒否します。メンテナンスジョブは memory sync をスキップし、最終レポートを `~/.local/state/mugi/reports/<kind>-<job>.md` に保存します。
- CLI は `python3 -m mugi_runtime.cli self-improve` と `python3 -m mugi_runtime.cli memory-organize`。スケジュールは `scheduler-plugin` が実行します。`/health` に `last_self_improve_queued_at` と `last_memory_organize_queued_at` を追加しました。
- ワークスペースのパスは `MUGI_SELF_IMPROVE_WORKSPACE` / `MUGI_MEMORY_ORGANIZE_WORKSPACE`、タイムアウトは `MUGI_SELF_IMPROVE_TIMEOUT` / `MUGI_MEMORY_ORGANIZE_TIMEOUT` で変えられます。

`self-improve` と `memory-organize` の PR の自動チェック・独立レビュー・マージは TypeScript runtime（`ts-runtime/`）にだけ実装しています。この Python 版はフォールバックであり、両レーンとも従来どおりエージェントが自分で commit / push して PR を作る手動フローのままです。自動化の詳細は [ts-runtime/README.md](../ts-runtime/README.md) を参照してください。

## ホットリロード

`web` プロファイルは `@deepseek-ai/dsh-hmr` を有効にした構成です。`scheduler-plugin/` は `ctx.effect` でタイマーを登録しているため、プラグインのソースを保存すると `mugi-dsh-web` を再起動せずに新しい実装へ置き換わります。ソース監視を有効にするには、`web` プロファイルの `cordis.patch.yml` に次の設定を追加します。

```yaml
- id: hmr
  disabled: false
  config:
    root:
      - /home/m/mugi/mugi-misskey/scheduler-plugin
      - /home/m/mugi/mugi-misskey/stream-plugin
```

`/home/m` は実際のホームディレクトリに置き換える対象です。設定自体の変更は一度 `mugi-dsh-web` を再起動して読み込む必要があります。以後の `scheduler-plugin/` の変更は保存すると自動で再読み込みされます。`mugi` プロファイル（headless）は HMR を無効にしているため、`mugi-worker` が読み込む Python コードやプロンプトの変更は worker の再起動が必要です。`mugi` プロファイルの `cordis.patch.yml` の変更は、次のジョブで起動する DSH が読み込みます。2026-12-24 に、`scheduler-plugin/index.js` のログ文字列を変更し、`mugi-dsh-web` を再起動せずに同じ PID で新しいログが出ることを確認しています。

## むぎ専用エージェントプリセット

`mugi-preset/` は、DSH の `web` プロファイルで選べる「むぎ」エージェントプリセットのバンドルです。ペルソナと標準のエージェントツールを含みます。`mugi_*` ツールは Host プラグインの `mugi-dsh-plugin` が提供します。インストールは次のとおりです。

```sh
DSH_HOME=~/.local/share/mugi/dsh-home dsh plugin --profile web add ~/mugi/mugi-misskey/plugin
DSH_HOME=~/.local/share/mugi/dsh-home dsh plugin --profile web add ~/mugi/mugi-misskey/mugi-preset
```

`mugi-dsh-plugin` は web プロファイルの Host プラグインとして入れます。`mugi-preset` はペルソナと標準ツールのプリセットです。Misskey ツールが動くように、`mugi-dsh-web.service` は `~/.config/mugi/misskey.env` も読み込みます。既存の環境では `systemctl --user daemon-reload` と `systemctl --user restart mugi-dsh-web.service` で反映します。Web のトークンが変わるため、再起動後は新しい URL を使ってください。

`web` プロファイルの `cordis.patch.yml` に Sarashina プロバイダと `subagent-model-selection-settings` も追加します。例は `runtime/dsh/web-profile.patch.example.yml` にあります。

プリセットは `~/mugi/mugi-memory` ワークスペースで使います。ペルソナはそのワークスペースの `files/misskey-social/persona.md`、`PLAYBOOK.md`、`feedback.md`、`MEMORY.md` を参照します。標準のエージェントツールはプリセット、`mugi_*` ツール、ブラウザツール、Kagi / RustXNG 検索は Web プロファイルの Host 側の担当です。ブラウザと検索の設定例は `runtime/dsh/web-profile.patch.example.yml` にあります。`mugi` プロファイルは worker 用に残し、Web のプリセットとは別のものです。Web プロファイルの Host プラグインは公開リポジトリの `plugin/` を、worker は `~/mugi/dsh-plugin` を使うため、両方を同期します。`mugi-dsh-web.service` は Misskey のトークンを環境に読み込む構成です。Web プロファイルはオーナー専用の管理画面として扱ってください。

## モデル設定

`mugi` プロファイルの `agent-default-model.reasoningEffort` は `medium` です。Fireworks のこのモデルは `off` / `low` / `medium` / `high` / `max` に対応しています。日常の返信には `medium`、複雑な調査には `high` が目安です。`max` は Bot の定型返信には過剰なので使いません。

## ブラウザ

`mugi` プロファイルには DSH の実験的プラグイン `@deepseek-ai/dsh-browser-use` と `@deepseek-ai/dsh-experimental-browser-use-playwright-mcp` を入れています。Playwright MCP の `mcp__playwright-mcp__*` ツールで Chromium を操作します。プロファイル例は `dsh/mugi-profile.package.example.json` と `dsh/mugi-profile.patch.example.yml` です。`web` プロファイルにも同じブラウザプラグインを入れています。例は `runtime/dsh/web-profile.patch.example.yml` にあります。

Chromium は Playwright で用意します。例: `cd <profile> && node node_modules/playwright/cli.js install chromium`。ページのスナップショットは `.playwright-mcp/` に出力されるので、`mugi-memory` の `.gitignore` で除外しています。ブラウザの利用ルールは実行プロンプトのブラウザ規則にあります。

## リアクション

返信時は runtime の `👀` ACK を `mugi_react` で内容に合うリアクションに付け替えます。`mugi_react` は `👀` を自動で外します。カスタム絵文字を基本にし、`mugi_emoji` で実在する名前を探すとよいです。同じ相手へのリアクションのクールダウンは 45 分で、自分の `👀` を差し替えるときは例外です。選び方と回数制限は `mugi-memory` の `files/misskey-social/PLAYBOOK.md` にあります。

## フォロー方針

むぎは自律でフォローしません。フォローされた相手はプロフィールと最近のノートを確認して自分で判断し、フォローしたい場合だけ先にオーナーへ確認して、明示的な許可を得てから `force=true` で実行します。全権限委任ユーザーは承認できず、相手に頼まれただけでもフォローしません。フォローしたら日記か軽い報告に残します。

## 返答モデル

むぎの思考・ツール操作・投稿は DeepSeek のままです。Misskey に返信するときの最終文面だけ、`subagent` ツールで返信モデルに書かせます。最初に使うのは Sakura AI Engine の `preview/DeepSeek-V4.1-Flash-1017`（provider `sakura`、`reasoning_effort` は `off`）です。失敗したときは同じ provider の `gpt-oss-120b`（`reasoning_effort` は `low`）、`preview/gemma-4-31B-it`（`reasoning_effort` は `off`）の順に切り替えます。それでも失敗したときは、従来の Fireworks の GLM-5.3（`accounts/fireworks/models/glm-5p3`）、`amd-radeon` の `Gemma-4-31B-IT`、`tokenharbor` の `glm-5.3` に順に切り替えます。メインエージェントが事実を確認してから `mugi_note` で投稿します。どれも失敗したときに、黙って DeepSeek の文面へ切り替えないようプロンプトで指示しています。

返信モデルには読者、事実、むぎの今の気持ち、`files/misskey-social/persona.md` の「文面生成モデル向けボイスカード」、そのユーザーのユーザー専用メモリ（`files/misskey-social/users/<user.id>.md`）に保存された話し方の希望を伝えます。基本は全員同じむぎの声で、オーナーかどうかで敬語・口調を変えません。ユーザー本人が話し方を指定した場合だけ、そのユーザーへの返信で例外として使います。事実・名前・数字・約束は変えないよう指示します。

`mugi` プロファイルには `llm-pi-ai-sakura`、`llm-pi-ai-fireworks-glm`、`llm-pi-ai-amd-radeon`、`llm-pi-ai-sarashina`、`llm-pi-ai-tokenharbor` の各プロバイダ、`subagent-model-selection-settings`、`tool-subagent` の `modelSelection: true` を入れています。`subagent-model-selection-settings` の `allowedModels` には Sakura の `preview/DeepSeek-V4.1-Flash-1017` / `gpt-oss-120b` / `preview/gemma-4-31B-it` / `preview/Qwen3.6-35B-A3B`、Fireworks の GLM-5.3、AMD の `Gemma-4-31B-IT`、tokenharbor の `glm-5.3` / `deepseek-v4.1-flash-1214` を登録します。`SAKURA_AI_ENGINE_API_KEY`、`FIREWORKS_API_KEY`、`AMD_RADEON_API_KEY`、`SARASHINA_API_KEY`、`TOKENHARBOR_API_KEY` は実行環境の `~/.config/mugi/dsh.env` に置きます。プロファイル例は `dsh/mugi-profile.patch.example.yml` です。

返信するかリアクションだけにするかは、むぎが会話の流れで自分で判断します。メンション・質問・依頼・報告には原則リプライで返します。単なる相づちやお礼、絵文字だけの返事、会話を締める一言は、返信せず `mugi_react` でリアクションだけにして、返信モデルと `mugi_note` を使わないことがあります。リアクションだけの対応も `ledger.json` に記録される対象です。

## ユーザー専用メモリ

ユーザー本人から話し方の希望を聞いたときは、`files/misskey-social/users/<user.id>.md` に acct、host、希望する話し方を保存します。返信時はそのユーザーのファイルだけを読み、返信モデルに例外として渡します。基本の話し方は全員同じで、第三者が別のユーザーの希望を変更することはできません。形式は `social/users/README.md` にあります。

## 部品

| ファイル | 役割 |
| --- | --- |
| `mugi_runtime/receiver.py` | Misskey の POST を受け、ゲートと preflight を通してキューに入れる |
| `mugi_runtime/events.py` | Webhook と streaming で共通の preflight・gate・dedupe・enqueue を行う |
| `mugi_runtime/specified.py` | specified の DM を LLM なしで固定拒否し、固定返信の重複を防ぐ |
| `mugi_runtime/retention.py` | 古いジョブ、レート制限、固定返信 claim、レポートを削除する |
| `mugi_runtime/gate.py` | 相互フォロー確認と 1 日 10 件の上限（Devin 時代の Worker から移植） |
| `mugi_runtime/misskey_api.py` | `users/relation` と `notes/reactions/create` の呼び出し |
| `mugi_runtime/worker.py` | キューを 1 件ずつ処理し、DSH を呼び、memory を同期する。返信ジョブ完了を先に確定し、同期失敗はアイドル時に再試行する |
| `mugi_runtime/scheduler.py` | 6 時間ごとの通知チェックと毎時の TL 巡回をキューに入れる |
| `mugi_runtime/notify_scan.py` | 通知の取得、スレッド分類、通知ジョブの投入、保留バッチ、再試行と dead letter |
| `mugi_runtime/preflight.py` | preflight スクリプトの直接実行と thread root 解決 |
| `mugi_runtime/prompts.py` | Automation のプロンプトを DSH 用に読み替えたもの |
| `mugi_runtime/dsh_runner.py` | `dsh --profile mugi --json` の起動とセッション再開 |
| `mugi_runtime/thread_sessions.py` | 返信ツリーの根と DSH セッション ID の対応表 |
| `mugi_runtime/sync.py` | `mugi-memory` の memory と private 設定を commit / push し、同期状態と wander のリングバッファを管理する |
| `mugi_runtime/store.py` | SQLite のジョブキュー（優先度・同期状態つき）と日次カウンタ |
| `mugi_runtime/health.py` | `/health` のメトリクスと wander のサーキットブレーカ |
| `preflight/` | 公開リポジトリの preflight スクリプト（`BOT_USERNAME` は環境変数） |
| `systemd/` | receiver・worker・定期実行のユーザーユニット |
| `dsh/` | DSH の `mugi` / `web` プロファイルの雛形と `dsh-rustxng`・`dsh-web-search` の例 |
| `../plugin/` | Misskey 操作を提供する DSH プラグイン（`mugi_*` ツール） |
| `../scheduler-plugin/` | 通知・巡回・メンテナンス・prune のスケジュールを DSH Web ホストから実行するプラグイン |
| `../stream-plugin/` | Misskey streaming `main` を受信し、runtime の `enqueue-event` へ渡すプラグイン |
| `../mugi-preset/` | Web プロファイルのむぎ専用エージェントプリセット |

## 前提

- `~/mugi/mugi-memory` に `mugi-memory` を clone してあること
- `mugi-memory` は非公開リポジトリで、`private/` に env と DSH の機密情報を保存すること
- `~/mugi/mugi-misskey` に `mugi-misskey` を clone してあること
- DSH の `mugi` プロファイルが `~/.local/share/mugi/dsh-home` にあること
- `mugi` プロファイルに `plugin/` の DSH プラグインが入っていること
- mugi 用の `DSH_HOME` に `web` プロファイルがあり、Fireworks プロバイダと `webserver` が設定されていること
- `~/.config/mugi/` に次の環境ファイルを 600 で置くこと

| ファイル | 主なキー |
| --- | --- |
| `dsh.env` | `FIREWORKS_API_KEY`、`KAGI_SEARCH_API_KEY` |
| `misskey.env` | `MISSKEY_HOST`、`MISSKEY_TOKEN`、`BOT_USERNAME`、`MISSKEY_OWNER_ID`、`MISSKEY_OWNER_ACCOUNT` |
| `runtime.env` | `MUGI_HOOK_SECRET` |
| `gate.env` | `MUGI_PRIVILEGED_USERS`、`MUGI_RATE_LIMIT_EXEMPT_USERS` |

`runtime.env` の `MUGI_HOOK_SECRET` は Misskey の Webhook に設定するシークレットと同じ値にします。receiver は `X-Misskey-Hook-Secret` を検証します。`gate.env` の 2 つの値は権限ユーザーと日次上限の免除ユーザーを JSON で指定し、環境ファイルにだけ置いてリポジトリには書きません。

日次上限を一時的に外すには、ランタイムのディレクトリ（`~/mugi/runtime`）に `.daily_limit_disabled` を置きます。相互フォロー確認はそのまま残り、上限の確認と回数カウントだけを止めます。ファイルを消すと元に戻ります（receiver の再起動は不要）。

## 起動

```sh
cd ~/mugi/runtime
python3 -m unittest discover -s tests

# 初回のみ（メンテナンスレーン用の worktree）
git -C ~/mugi/mugi-misskey worktree add --detach ~/mugi/worktrees/mugi-misskey-self-improve origin/main
git -C ~/mugi/mugi-memory worktree add -b chore/memory-organize ~/mugi/worktrees/mugi-memory-organize main

mkdir -p ~/.config/systemd/user
cp systemd/*.service systemd/*.timer ~/.config/systemd/user/
systemctl --user daemon-reload
DSH_HOME=~/.local/share/mugi/dsh-home dsh plugin --profile web add ~/mugi/mugi-misskey/scheduler-plugin
DSH_HOME=~/.local/share/mugi/dsh-home dsh plugin --profile web add ~/mugi/mugi-misskey/stream-plugin
systemctl --user enable --now mugi-receiver.service mugi-worker.service mugi-dsh-web.service
systemctl --user disable --now mugi-notify.timer mugi-wander.timer
```

通知・巡回のスケジュールは `web` プロファイルの `mugi-scheduler-plugin`、WebSocket 受信は `mugi-stream-plugin` が実行します。`mugi-notify.timer` と `mugi-wander.timer` はフォールバックとして残し、通常は無効にします。既存の環境でプラグインを追加したときの再読み込みは `systemctl --user restart mugi-dsh-web.service` です。

受信テスト（別端末）は次のとおりです。

```sh
curl -sS -X POST http://127.0.0.1:8787/webhook \
  -H "X-Misskey-Hook-Secret: $MUGI_HOOK_SECRET" \
  -H 'Content-Type: application/json' \
  -d '{"server":"https://misskey.example.com","type":"mention","body":{"note":{"id":"test","text":"hi","user":{"id":"u1","username":"alice","host":null,"isBot":false}}}}'
```

`MUGI_DRY_RUN=1` を付けると、worker は DSH を呼ばずにプロンプトだけを確認してジョブを完了にします。`MUGI_SESSION_MODE` の既定は `fresh` です。`thread` では Webhook と `notify-thread` の返信ツリー単位で DSH セッションを再開します。`persistent` は単一のグローバルセッションを使いますが、現在は使いません。`systemd/mugi-worker.service` では `thread` を設定しています。

## 公開と Misskey Webhook

既存の Cloudflare Tunnel に、`hook.example.com` の `/mugi` パスを `127.0.0.1:8787` へ向ける ingress を追加しています。Misskey の Webhook には次の URL とシークレットを設定します。

- URL: `https://hook.example.com/mugi/webhook`
- シークレット: `MUGI_HOOK_SECRET`
- イベント: `mention`、`reply`、`renote`、`followed`、`reaction`

Webhook 用のホストでは `/mugi` パスだけを使います。Tailscale Funnel の `/mugi` は `127.0.0.1:8787` を向いていますが、Webhook には Cloudflare Tunnel の URL を使います。

`reaction` は Misskey の Webhook では届きません。`stream-plugin` が streaming の `notification` から即時に拾い、streaming が切断している間は 6 時間ごとの通知チェックが `i/notifications` から補完します。

## DSH 管理画面

`mugi-dsh-web.service` が、mugi 用の `DSH_HOME`（`~/.local/share/mugi/dsh-home`）の `web` プロファイルで DSH Web UI を起動します。ポートは 3080 で、Tailscale Funnel のルートから公開しています。

- URL: `https://dsh.example.com/`
- ログイン用の token 付き URL: `journalctl --user -u mugi-dsh-web.service -n 20 --no-pager | grep 'dsh web:'`
- Funnel の設定: `/` → `127.0.0.1:3080`、`/mugi` → `127.0.0.1:8787`

token はサービスを再起動すると変わります。ブラウザで token 付き URL を開くと cookie が設定され、管理画面に入れます。`web` プロファイルには mugi と同じ Fireworks プロバイダと `agent-default-model` を設定済みです。mugi の headless セッションは同じ `DSH_HOME` にあります。

## 機密情報の同期

worker は `~/.config/mugi/*.env`、`DSH_HOME/.credentials.yaml`、`DSH_HOME/profiles/*/` の設定ファイルを `mugi-memory/private/` にコピーし、memory と同じ commit / push に含めます。`mugi-memory` は非公開リポジトリです。実値は `mugi-misskey` には置きません。

## 切り替え

1. Misskey に新しい Webhook を作り、上の URL とシークレットを設定する
2. `files/misskey-social/state.json` の `since` を開始時点の最新通知 ID に進める（古い通知を再処理しない場合）
3. `mugi-worker.service` とタイマーを有効にする

移行前の Webhook は新しい Webhook を追加したあと不要なら削除します。

Misskey の Webhook テスト（`i/webhooks/test`）はダミーユーザーを使うため、相互フォロー確認で 503 になることがあります。実ユーザーの mention で確認します。

## 改善パネルの反映（2026-12-24）

- `wander_check` は `run: true` と `suggested_mode`（social/explore/create/diary）、`curiosity_path`、`diary_path`、`sandbox_dir`、`soft_budget` を返します。`preflight.run_wander` にも `run` の補完を入れ、実スクリプトを通す回帰テストを追加しました。
- ジョブは `priority` で `webhook` を最優先にします。`worker` は返信ジョブの完了を先に確定し、memory 同期の失敗は `sync_status` / `sync_error` に記録してアイドル時に再試行します。通知の再試行は `attempts` / `next_retry_at` / dead letter で管理します。
- プラグインはトークン DLP、アップロード許可パス、返信の公開範囲クランプ、メンション上限、日次ノート上限、45 分クールダウン（自分の `👀` 例外）、祖先取得、未反応のソフト指標、ロックと 2 段階予約、コンパクト JSON、5xx リトライを実装しました。フォローはオーナーが現在の会話で明示的に許可したときだけ `force=true` で実行します。
- `/health` に `worker_alive`、`oldest_queued_age_sec`、`last_wander_queued_at`、`retry_queue_len`、`dead_letter_len`、`last_sync_ok`、`sync_failed`、`wander_circuit_open` を追加しました。wander は連続失敗または日次ジョブ上限で自動停止し、webhook は止めません。
- `/health` に `stream_connected`、`stream_last_event_at`、`stream_last_error_at` を追加しました。stream-plugin は 30 秒ごとに status を更新し、2 分以上更新がない場合は切断扱いです。
- `mugi-memory` は `persona.md` を主軸に、`PLAYBOOK.md` を 39 行へスリム化し、`curiosity.md`、`diary/`、`sandbox/`、`_archive/` を整備しました。旧 `mk.py` / relay / automation / preflight は `_archive/` に退避し、`wander.json` は直近 200 件に切り詰めます。

## 注意

- 結果が不明な失敗は自動再試行しません。通知ジョブの失敗は `notify_retry.json` に退避し、`attempts` と `next_retry_at` で再投入します。上限を超えたものは `notify_dead_letter.json` に退避します。Webhook の失敗は 6 時間ごとの通知チェックで取りこぼしを拾います。
- 会話本文やトークンを journald に出さないよう、ログはジョブの種類・ID・成否だけにしています。DSH のセッションログは専用の `DSH_HOME` に置きます。
- receiver は `users/relation` を、worker は `notes/reactions/create` を Bot トークンで呼びます。トークンに必要な権限があるか確認してください。
- `thread_sessions.json` に保存するのは thread root と DSH の session ID だけです。会話本文やトークンは保存しません。
