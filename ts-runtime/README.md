# mugi TypeScript runtime

2026-12-25 に、Python の `runtime/` を TypeScript へ移植した本番ランタイムです。Node 26 の TypeScript 実行と `node:sqlite` を使い、DSH はこれまでどおり CLI（`dsh --profile mugi --json`）で呼びます。Python 版は `runtime/` にフォールバックとして残しています。

## 構成

- `src/receiver.ts`: Webhook 受信、secret と server の検証、`/health`
- `src/events.ts`: Webhook / streaming 共通の preflight、gate、dedupe、enqueue
- `src/notify_scan.ts`: `i/notifications` のスキャン、スレッド単位のジョブ化、retry / dead letter
- `src/worker.ts`: SQLite キューを単一実行し、DSH の agent turn を呼ぶ
- `src/dsh_runner.ts`: `dsh` の起動、JSON イベントの解析、thread session の再利用
- `src/sync.ts`: `mugi-memory` の private ファイル同期と git commit / push
- `src/scheduler.ts`: notify / catch-up / wander / maintenance のキュー投入
- `src/retention.ts`: 古いジョブ、固定返信 claim、日次カウント、レポートの削除
- `src/specified.ts`: specified（DM）の固定拒否、オーナー例外、日次レート制限
- `src/prompts.ts` と `src/prompts.json`: Python 版と同じプロンプト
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
node src/cli.ts memory-organize
node src/cli.ts prune
node src/cli.ts enqueue-event
```

環境変数と env ファイルは Python 版と同じです。`MUGI_RUNTIME_DIR` は従来の `~/mugi/runtime` を指したままにし、`.daily_limit_disabled` を共有します。TypeScript のコードは `~/mugi/runtime-ts` に置き、`config.ts` が自分のディレクトリを `TS_RUNTIME_ROOT` として DSH の harness 対象に含めます。

## プラグインとの接続

`stream-plugin` と `scheduler-plugin` は、`~/mugi/runtime-ts/src/cli.ts` が存在すれば Node で TypeScript CLI を呼びます。`MUGI_RUNTIME_IMPL=python` で Python CLI に戻せます。`MUGI_RUNTIME_TS_CLI` で CLI のパスを上書きできます。Web ホストの再起動は不要で、プラグインの HMR 再読み込みで切り替わります。

## テストと検証

```sh
node --test test/*.test.ts
```

TS のテストは、store の dedupe と prune、specified の固定返信・重複・レート制限、オーナー例外、events の public / specified、通知の変換と catch-up のレート制限、retention、worker の dry-run を確認します。追加で、本番 DB のコピーに対する receiver の shadow 実行、worker の dry-run、実 DSH への `dsh_runner` 実行、一時 git リポジトリでの `syncMemory` を確認しました。

## フォールバック

Python 版の systemd ユニットと `~/mugi/runtime` は残しています。切り戻すときは、バックアップした `mugi-receiver.service` / `mugi-worker.service` を戻して `daemon-reload` し、Python サービスを起動します。プラグインも Python に戻す場合は `MUGI_RUNTIME_IMPL=python` を設定して HMR 再読み込みするか、`~/mugi/runtime-ts/src/cli.ts` を退避します。
