# Devin 時代の資料（アーカイブ）

ここは Devin 時代の構成と資料を保管する場所です。現在の DSH 構成では使いません。現在の構成は [docs/dsh-runtime.md](../docs/dsh-runtime.md) と [runtime/](../runtime/) を参照してください。アーカイブ内のコードとテストは現在の CI では実行しません。

## アーカイブしたもの

- `harness/`: Devin 時代の Misskey CLI（`mk.py`）
- `relay/`: Cloudflare Worker のリレーと Durable Object
- `automations/`: Devin Automation のプロンプトと preflight
- `tests/`: Devin 時代のコンポーネントのテスト
- `docs/setup-with-devin.md`: Devin 時代のセットアップ手順
- `docs/knowledge/misskey.md`: Devin 時代の運用知識
- `docs/adr/`: Devin 時代の設計メモ（ADR）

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
| 交流ルール | [social/](../social/) | 口調・好感度・TL 巡回のルール（`PLAYBOOK.md`）と、状態を保存する JSON のひな形 |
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
