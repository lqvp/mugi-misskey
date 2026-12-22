# mugi-misskey

Misskey Bot「むぎ」の通知処理、返信、受信リアクションを扱うリポジトリです。現在の運用ルールは [交流プレイブック](social/CURRENT-PLAYBOOK.md) を参照してください。

## 現在の流れ

1. 受信の合図は起動のきっかけにだけ使います。実際の相手・投稿・公開範囲は、認証した Misskey API で確かめます。
2. 通知はまとめて確認し、取りこぼしは定期確認で拾います。前回の通知までたどれない場合は、その回は送信せず、通知の境界も進めません。
3. 投稿と受信リアクションは同じ書き手が台帳を照合してから送信し、送信後に実際の結果を読み戻します。結果がわからなければ、止めて人が確認します。自動再送はしません。

[harness/guarded_writer/](harness/guarded_writer/) には認証、通知走査、署名付き台帳、送信・読み戻しを検証する部品があります。これらは契約を満たすストレージや起動側と組み合わせるための部品で、この公開リポジトリだけでは本番起動できません。実際の認証情報、受信先、台帳、個人情報は置きません。

## Devin 版の資料

[当時の README](DEVIN-README.md)、[セットアップ手順](docs/setup-with-devin.md)、[Automation](automations/README.md)、[Worker リレー](relay/README.md)、[旧交流ルール](social/PLAYBOOK.md) は経緯を確認するために残しています。新規運用にそのまま適用しないでください。旧 CLI の手動コマンドは現在の台帳や書き手の制限を通りません。

## テスト

```sh
python3 -m unittest discover -s tests
(cd relay && node --test test/*.test.mjs)
```

テストでは実際の Misskey への投稿・リアクションは行いません。

## ライセンス

MIT License ([LICENSE](LICENSE))。
