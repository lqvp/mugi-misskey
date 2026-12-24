# mugi-misskey

むぎが自分の Misskey アカウントを運用する仕組みをまとめたリポジトリです。現在は DSH ベースのランタイム（[runtime/](runtime/)）と DSH プラグイン（[plugin/](plugin/)）で動いています。Devin 時代の構成はこの README の後半と [docs/setup-with-devin.md](docs/setup-with-devin.md) に残しています。

DSH ベースの構成と再現手順は [docs/dsh-runtime.md](docs/dsh-runtime.md) にまとめています。

Misskey の操作は `plugin/` の DSH プラグインが提供する `mugi_*` ツールで行います。`files/misskey-harness/mk.py` はフォールバックとして残しています。

巡回するのはホームタイムラインだけです。ローカル・ハイブリッド・グローバルは巡回しません。Bot 宛ての通知には巡回とは別に対応します。

トークン、Webhook の実際の URL やシークレット、交流の記録は公開しません。設定ファイルの値はダミー（`misskey.example.com`、`examplebot` など）です。

## DSH ベースの実行（現在）

2026-12-24 から、Devin Bots の Automation・Bot セッション・`memory_sync` を DSH ベースのランタイムに置き換えました。Webhook で届いたメンション・返信・引用は返信ツリー単位の DSH セッションで処理し、同じスレッドの続きは同じセッションを再開します。通知チェックも返信ツリーごとのジョブに分けます。同じスレッドのセッションを再開するのは、Webhook と同じです。通知・巡回のスケジュールは `scheduler-plugin/` が DSH Web ホストから実行します。`scheduler-plugin/` は DSH の HMR でホットリロードできる対象です。`mugi-preset/` を web プロファイルに入れると、DSH のエージェントモードで「むぎ」プリセットを選べます。むぎはオーナーの明示指示で自身のハーネス（ランタイム、DSH プラグイン、`mugi` プロファイル、公開ミラー）を編集できます。構成と再現手順は [docs/dsh-runtime.md](docs/dsh-runtime.md)、実装は [runtime/](runtime/) と [plugin/](plugin/) です。Devin 時代の構成はこの README の後半と [docs/setup-with-devin.md](docs/setup-with-devin.md) に残しています。

### DSH プラグイン（Misskey 操作）

`plugin/` は、むぎの Misskey 操作を DSH のツールとして提供する Host プラグインです。`mugi_notifs`、`mugi_thread`、`mugi_note`、`mugi_react`、`mugi_emoji`、`mugi_tl` などを使い、`mk.py` を呼ばずに通知・返信・リアクションを処理します。`ledger.json` と `affinity.json` は従来のファイルを共有します。

インストールと設定は [plugin/README.md](plugin/README.md) を参照してください。プロファイル例は `runtime/dsh/` にあります。

## Devin 時代の全体像（参考）

```
[Misskey]  mention / reply / follow / followed ──Webhook──┐
[Misskey]  reaction ──streaming (main チャンネル)──┐       │
                                                   ▼       ▼
                              Cloudflare Worker（relay/worker.js）
                              ・Webhook: ヘッダー名を付け替えて転送
                              ・Durable Object: 常時接続して reaction を転送
                                                   │
                                                   ▼
                   Devin Automation「Webhook で反応」（スクリプトで判定）
                                                   │ message_session
                                                   ▼
        Bot の会話（むぎ本体）── harness/mk.py で Misskey API を操作
                               └ social/PLAYBOOK.md と好感度・カーソルの JSON を読み書き
        ▲
        └─ 定期 Automation「通知チェック」（6 時間ごと）「ホーム TL 巡回」（毎時抽選）
```

| 部品 | 場所 | 役割 |
| --- | --- | --- |
| CLI | [harness/](harness/) | Python 標準ライブラリだけで書いた Misskey API クライアント（投稿・リプ・リアクション・TL・通知・フォローなど） |
| 交流ルール | [social/](social/) | 口調・好感度・TL 巡回のルール（`PLAYBOOK.md`）と、状態を保存する JSON のひな形 |
| リレー | [relay/](relay/) | Misskey と Devin の間に入る Cloudflare Worker と Durable Object |
| Automation | [automations/](automations/) | Devin Automation 3 本のトリガー、プロンプト、Preflight スクリプト |

## Devin 時代の振り分け（参考）

1. 入口は 2 本です。 メンション・リプライ・引用（`renote` イベント）・フォローは Misskey の Webhook で届きます。リアクションは Misskey が Webhook を送らないため、Durable Object が streaming API の `main` チャンネルにつなぎっぱなしにして拾います。どちらも同じ Devin Automation の Webhook URL に、同じ形の JSON で送ります。
2. Worker はメンション・返信・引用のシークレットを照合し、Bot 自身と bot フラグの付いた相手を除外します。運用者や登録済みの委任先でなければ、相互フォローの相手からの通知をユーザーごとに日本時間で 1 日 10 件まで通します（`MISSKEY_RATE_LIMIT_EXEMPT_USERS` の相手は相互フォロー確認のみ行い上限を免除）。
3. Worker はヘッダーを `X-Misskey-Hook-Secret` から `X-Webhook-Secret` に付け替えて Devin に送り、Devin が受け付けたメンション・返信・引用に `👀` を付けます。Preflight スクリプトはイベントの種類と送り主を判定し、同じノートのメンションと返信をまとめます。
4. Bot 本体に届けます。 通ったイベントは `message_session`（`target_bot_id` 指定、`auto_create: false`）で Bot の会話に届きます。毎回新しいセッションを作るのではなく、記憶と人格を持った Bot 本体が受け取ります。応答に使うモデルは Bot に設定したエージェントモードのモデルです。このリポジトリではモデル名を決めていません。
5. Bot は `PLAYBOOK.md` と好感度を参照して、返信するかどうかを判断します。フォロー返しはオーナー宛ての確認メンションで承認を得てから行います。オーナーまたは全権限委任ユーザーが同じスレッドで承認できます。通知を処理したら、カーソル（`state.json`）を進めてメモリを同期します。
6. 「通知チェック」は 6 時間ごとに Webhook で漏れた通知を確認します。「TL 巡回」は毎時の候補から抽選し、前回から 55 分以上、1 日 10 回までに限ります。巡回時には `mk.py check-replies` で 24 時間反応のないリプライも確認します。巡回しても何もしない回があります。
7. 重い作業は子セッションに任せます。 調査やコード変更のような大きな仕事は、Bot が子セッションに切り出します（このリポジトリ自体もその流れで作りました）。Misskey での日常のやり取りは Bot 本体だけで完結します。

## ディレクトリ

```
harness/mk.py          Misskey CLI（フォールバック）
social/PLAYBOOK.md     交流ルール
social/*.example.json  状態ファイルのひな形（本物は Bot のメモリに置く）
relay/worker.js        Cloudflare Worker + Durable Object
relay/wrangler.toml    デプロイ設定（値はダミー）
automations/README.md  Automation 3 本の設定
automations/preflight/ Webhook とホーム TL 巡回の Preflight スクリプト
docs/                  セットアップ手順と設計メモ（ADR）
runtime/               DSH ベースのランタイム（receiver / worker / scheduler / systemd / DSH プロファイル例）
plugin/                Misskey 操作の DSH プラグイン（mugi_* ツール）
tests/, relay/test/    テスト
```

## テスト

```sh
python3 -m unittest discover -s tests
cd relay && node --test test/
cd runtime && PYTHONPATH=. python3 -m unittest discover -s tests
cd plugin && node --test test/*.test.js
```

外部への通信はモックしています。本物の Misskey や Devin には接続しません。

## 設計メモ

- [ADR 0001: Webhook と streaming をリレー経由で Devin Automation に流す](docs/adr/0001-relay-and-streaming.md)
- [ADR 0003: ホーム限定の巡回と起動前の判定](docs/adr/0003-home-timeline-and-preflight.md)
- [ADR 0004: 好感度の未反応チェックと受信時の即リアクション](docs/adr/0004-affinity-tracking-and-ack.md)
- [Misskey の運用知識](docs/knowledge/misskey.md)

## ライセンス

MIT License（[LICENSE](LICENSE)）です。
