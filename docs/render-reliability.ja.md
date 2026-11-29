# 非同期レンダリング信頼性評価

[中文](render-reliability.md) · [English](render-reliability.en.md)

このスイートは、実際の H3Mise REST API と MCP stdio プロセスを使い、レンダー送信、検索、待機、キャンセル、復旧を検証します。Agent は決定論的なプロトコルドライバーであり、LLM の品質評価ではありません。E2E では独立した `H3MISE_HOME`、ランダムポート、オフライン Mock Provider を使用し、有料 API やユーザーの `~/.h3mise` にはアクセスしません。

## コマンド

```bash
# 決定論的なキュー・キャンセル・有界待機テスト
pnpm test:reliability:module

# レポート生成と短い実サービスゲート
pnpm test:reliability:ci

# 完全な REST/MCP マトリクス
pnpm test:reliability

# ポーリング、SSE、有界待機の比較
node scripts/reliability/run.mjs \
  --scenario polling --arms 50,250,1000,adaptive,sse,wait

# 複数 Agent の待機と複数波のバッチ
node scripts/reliability/run.mjs --scenario wait-agents --arms 16
node scripts/reliability/run.mjs --scenario batch --arms 16

# 未変更のソースツリーにも同じハーネスを実行
node scripts/reliability/run.mjs \
  --target-root /path/to/pristine-h3mise --label baseline \
  --output artifacts/reliability/baseline
```

出力ディレクトリは新規である必要があり、既存の証跡は上書きされません。`--repeat N` で反復、`--scenario name` で個別再現ができます。

## Agent のポーリングループなしで待機

`submit_render` の `jobId` と `projectId` を `wait_render_job` に渡します。待機は既定 25 秒、最大 30 秒で、終了済みジョブは即時に返ります。`timedOut: true` は最新の非終了スナップショットであり、失敗ではありません。同じ呼び出しで待機を続けられます。

REST では `GET /api/render/:id/wait?projectId=...&timeoutSeconds=25` を利用できます。イベントは読み取りを起こすだけで、応答は必ず権威あるデータベースから再読します。タイムアウト、キャンセル、切断時にリスナーを解放します。

jobId と takeId はプロジェクトごとの採番です。明示した `projectId` はプロジェクト切替後も有効です。裸の ID は現在のプロジェクトを優先し、次に全体で一意の一致を使います。複数一致は 409 で、任意のプロジェクトは選びません。

読み取り専用の待機だけが、通信障害後に有界バックオフで再接続します。送信や曖昧な有料処理は自動再送されません。

## 完全な Mock 制作検証

`pnpm test:production` は、基線 MV、専門フローの短編ドラマ、改善後の MCP 自動制作 MV を実行します。実際の MCP stdio と REST で、Story/Shot 作成、Shot ごとの参照、Prompt/Preflight/レンダー、Take 選択、タイムライン、書き出しを行い、ffprobe で最終メディアを確認します。`--mode baseline`、`--mode drama`、`--mode improved` で個別実行も可能です。

すべての呼び出し、エラー、run/poll/wait 回数、書き出しパスを `summary.json` と `events.jsonl` に記録します。異なるアスペクト比には `framePolicy: "reference_only"`、手動 Prompt には正確な `<Picture N>` タグを使用します。自動制作は決定論的 Prompt を生成し、専門フローではインポートした PromptVersion と明示的な Take 選択を保持します。

## 検証範囲

- 決定論的：プロジェクト横断の調整、復旧の再入、遅延送信のキャンセル、送信中の即時リトライ、16 ジョブ、12 重複 intent、Provider 障害、イベント取りこぼし、タイムアウト/中断の後処理。
- 実サービス：MCP 制御、重複送信、有界待機、短いタイムアウト、バッチ、複数 Agent のポーリングと待機、キャンセル、待機プロセス中断、SIGKILL と再接続、復旧再入、同名 jobId。
- 比較：通常ポーリング、SSE、長待機、複数の Agent 数とバッチサイズ。長待機の要求とタイムアウトもコストに含めます。

各実行は `config.json`、`events.jsonl`、`summary.json`、`report.md` と個別ログを `artifacts/reliability/<run-id>/` に保存します。重複ジョブ/Provider タスク/Take、要求数、バイト数、終了検出遅延、キャンセル/復旧時間を記録し、失敗やタイムアウトも除外しません。

```bash
node scripts/reliability/report.mjs \
  --baseline artifacts/reliability/baseline \
  --candidate artifacts/reliability/candidate \
  --output artifacts/reliability/comparison.md
```

呼び出し手順は [Agent MCP](agent-mcp.ja.md)、履歴と測定結果は [中国語の詳細レポート](render-reliability-report.md) を参照してください。Mock は外部 Provider の SLA や、taskId が永続化前に失われた場合の exactly-once を保証しません。
