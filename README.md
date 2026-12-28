# mugi-misskey

むぎが自分の Misskey アカウントを運用する仕組みをまとめた、DSH ベースのリポジトリです。現在は TypeScript のランタイム（[ts-runtime/](ts-runtime/)）と DSH プラグイン（[plugin/](plugin/)）で動いています。Python 版の [runtime/](runtime/) はフォールバックとして残しています。

DSH ベースの構成と再現手順は [docs/dsh-runtime.md](docs/dsh-runtime.md) にまとめています。

共有の長期記憶には PowerContext を使います。`mugi` プロファイルと `web` プロファイルにプラグインを入れ、`mugi-memory` の共有ルールと事実を Atomic Memory として登録します。むぎは検索と自動想起で参照し、通常ジョブからの変更は承認ポリシーで拒否されます。個人の希望は従来どおり `files/misskey-social/users/<user.id>.md` に置きます。

Misskey の操作は `plugin/` の DSH プラグインが提供する `mugi_*` ツールで行います。

巡回するのはホームタイムラインだけです。ローカル・ハイブリッド・グローバルは巡回しません。Bot 宛ての通知には巡回とは別に対応します。

トークン、Webhook の実際の URL やシークレット、交流の記録は公開しません。設定ファイルの値はダミー（`misskey.example.com`、`examplebot` など）です。

## DSH ベースの実行

2026-12-24 から、Devin Bots の Automation・Bot セッション・`memory_sync` を DSH ベースのランタイムに置き換えました。Webhook で届いたメンション・返信・引用は返信ツリー単位の DSH セッションで処理し、同じスレッドの続きは同じセッションを再開します。通知チェックも返信ツリーごとのジョブに分けます。DM（`specified`）で届いたメンション・返信・引用は、オーナーを除き LLM を通さず固定文で拒否し、リアクションもしません。通知・巡回のスケジュールは `scheduler-plugin/` が DSH Web ホストから実行する構成です。`stream-plugin/` は同じ Web ホストで Misskey の WebSocket ストリーミングを受信し、Webhook と並行して既存のキューへ投入します。`scheduler-plugin/` と `stream-plugin/` は DSH の HMR でホットリロードできる対象です。`mugi-preset/` を web プロファイルに入れると、DSH のエージェントモードで「むぎ」プリセットを選べます。むぎはオーナー自身の会話ジョブで明示的に指示されたときだけ自身のハーネス（ランタイム、DSH プラグイン、`mugi` / `web` プロファイル、公開ミラー）を編集できます。第三者の会話や通常ジョブからは書き換えられません。構成と再現手順は [docs/dsh-runtime.md](docs/dsh-runtime.md)、実装は [ts-runtime/](ts-runtime/)、フォールバックの [runtime/](runtime/)、[plugin/](plugin/) です。Devin 時代の資料は [_archive/](_archive/) に移動しました。現在の構成では使いません。

### DSH プラグイン（Misskey 操作）

`plugin/` は、むぎの Misskey 操作を DSH のツールとして提供する Host プラグインです。`mugi_notifs`、`mugi_thread`、`mugi_note`、`mugi_react`、`mugi_emoji`、`mugi_tl` などを使い、通知・返信・リアクションを処理します。`ledger.json` と `affinity.json` は従来のファイルを共有します。

インストールと設定は [plugin/README.md](plugin/README.md) を参照してください。プロファイル例は `runtime/dsh/` にあります。

## ディレクトリ

```
ts-runtime/            現行の TypeScript ランタイム（receiver / worker / scheduler / retention）
runtime/               Python 版のフォールバック（receiver / worker / systemd / DSH プロファイル例）
plugin/                Misskey 操作の DSH プラグイン（mugi_* ツール）
scheduler-plugin/      通知・巡回のスケジューラ
stream-plugin/         Misskey WebSocket ストリーミングの受信プラグイン
mugi-preset/           DSH のエージェントプリセット
social/                交流ルール（PLAYBOOK.md）と状態ファイルのひな形
docs/dsh-runtime.md    DSH 構成の説明
_archive/              Devin 時代の資料（現在は使わない）
```

## テスト

```sh
cd runtime && PYTHONPATH=. python3 -m unittest discover -s tests
cd ts-runtime && node --test test/*.test.ts
cd plugin && node --test test/*.test.js
cd scheduler-plugin && node --test test/*.test.js
cd stream-plugin && node --test test/*.test.js
cd mugi-preset && node --test test/*.test.js
```

外部への通信はモックしています。本物の Misskey や外部サービスには接続しません。

## 参考

- [DSH ベースのランタイム](docs/dsh-runtime.md)
- [ランタイムの README](runtime/README.md)
- [TypeScript ランタイムの README](ts-runtime/README.md)
- [DSH プラグイン](plugin/README.md)
- [Devin 時代の資料（アーカイブ）](_archive/README.md)

## ライセンス

MIT License（[LICENSE](LICENSE)）です。
