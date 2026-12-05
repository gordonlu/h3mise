# H3Mise Agent MCP ガイド

[English](agent-mcp.md) · [中文](agent-mcp.zh.md)

H3Mise は追加依存のないローカル MCP stdio ブリッジを提供します。Codex などの MCP Agent が、プロジェクト読み取り、一括同期（`sync_project_spec`）、DirectorPlan、Prompt コンパイル、Preflight、バッチレンダリング、可逆な Take 選択・タイムライン書き出しを行えます。有料レンダーにはユーザーの明示的な承認と、その呼び出しでの `confirmPaid: true`（およびバッチでは `expectedJobs`）が必要です。Mock には確認不要で利用できます。API Key の受け渡し、Take 削除、プロジェクト削除は開放されていません。`H3MISE_MCP_PROFILE=compact` を設定すると、主要 10 ツールと `h3mise_call` のみの省トークン構成になります。

## 起動と接続

ローカル API を起動します。

```bash
pnpm dev:server
```

リポジトリのルートで `pnpm mcp` を実行するか、MCP クライアントから次を起動してください。

```bash
node tools/h3mise-mcp.mjs
```

既定 URL は `http://127.0.0.1:4789` で、`H3MISE_API_URL` で変更できます。Codex の詳細な設定例は [英語ガイド](agent-mcp.md) にあります。

## ワンクリックで完全制作

既存の自動制作パイプラインを、独自のオーケストレーションスクリプトなしで MCP から利用できます。

1. `get_auto_produce_plan` は正式な Shot、Provider 選択肢、レンダー数、blockers を返します。start を繰り返すのではなく、先に不足を解消してください。
2. `start_auto_produce` は現在のプロジェクトを開始し、`{projectId, run}` を返します。決定論的 Prompt を新規生成し、Preflight・レンダー・Take 選択・タイムライン組立・Film Check・書き出しを行います。手動でインポートした PromptVersion は**使用しません**。
3. 返された ID で `wait_auto_produce` を呼びます。

```json
{ "runId": "autorun-001", "projectId": "proj-...", "timeoutSeconds": 30 }
```

最新の run、`terminal`、`timedOut`、`reconnects` が返ります。`timedOut: true` は失敗ではなく非終了なので、同じ ID で待機を続けます。失敗した run には実際の `currentStep/error`、成功した run には `exportRelPath` が含まれます。待機は既定 25 秒、最大 30 秒です。

- Mock 以外の start には、その都度 `confirmRealProvider: true` が必要で、自動再試行はされません。読み取り専用の wait だけが有界バックオフで再接続します。
- 固定した PromptVersion や明示的な Take 選択が必要な場合は、`import_prompt → run_preflight → submit_render → wait_render_job` の専門フローを使い、その後 `list_review_queue` / `select_takes` / `quick_build_timeline` / `run_film_check` / `export_timeline`（または `run_agent_pipeline`）で選択・タイムライン組立・ローカル書き出しを行います。
- 参照画像は Shot ごとに設定します。アスペクト比が異なる場合は、派生したクロップ/拡張素材、または `framePolicy: "reference_only"` を明示してください。暗黙のクロップは行われません。手動 Prompt でアップロード画像を使う場合は、正確な `<Picture 1>`、`<Picture 2>` などのタグが必要です。
- Film Check 失敗時に強制書き出しをせず、返された問題を修正してください。

`pnpm test:production` で MV と短編ドラマを再検証できます。詳細は[非同期レンダリング信頼性ガイド](render-reliability.ja.md)を参照してください。

## shell ポーリング不要の待機

1. `submit_render` の応答から `id`（jobId）と `projectId` を保存します。
2. 同じ 2 つの ID を `wait_render_job` に渡します。

```json
{ "jobId": "job-001", "projectId": "proj-...", "timeoutSeconds": 25 }
```

応答には、最新の compact job と `terminal`、`timedOut`、`reconnects` が含まれます。

- 待機は既定 25 秒、最大 30 秒です。すでに終了したジョブは即時に返ります。
- `timedOut: true` は失敗ではなく、最新状態がまだ非終了であるという意味です。同じ ID で再度呼び出して待機できます。
- `LOCAL_READY`、`FAILED`、`CANCELLED`、`EXPIRED` は明示的な終了状態です。
- 読み取り専用の待機だけが、通信エラーや 5xx の後に再接続します。バックオフは 250ms から最大 2 秒です。400/404/409 は即時に返り、送信が自動再送されることはありません。
- Agent の待機プロセスを終了しても、サーバー側のレンダーはキャンセルされません。キャンセルには明示的な操作が必要で、Provider 側の停止は best-effort です。

REST でも同じ待機を利用できます。

```text
GET /api/render/:id/wait?projectId=...&timeoutSeconds=25
```

サーバーは終了イベントとタイムアウトの後にデータベースを再読し、完了・切断時にリスナーを解放します。

## プロジェクトと ID の曖昧さ

- `inspect_render_jobs` は単発の状態確認と診断用です。`inspect_jobs` はエクスポートなどのローカルバックグラウンド処理専用です。
- jobId と takeId はプロジェクトごとに採番されるため、複数プロジェクトに `job-001` が存在できます。プロジェクト切替後は `projectId` を渡してください。
- 裸の jobId は現在のプロジェクトを優先します。一致がない場合は全体で一意のものだけを返し、複数一致は 409 になります。任意のプロジェクトが選ばれることはありません。
- 待機中にプロジェクトを切り替えても、最初に解決した所有者を保持し、別プロジェクトの同名イベントで誤って復帰しません。

## 主なツール

- プロジェクトと Shot：`list_projects`、`create_project`、`open_project`、`list_shots`、`create_shot`、`inspect_shot`。
- 制作と検査：`build_context_package`、`apply_director_plan`、`compile_prompt`、`import_prompt`、`run_preflight`。
- レンダリング：`submit_render`、`inspect_render_jobs`、`wait_render_job`。ローカル処理には `inspect_jobs`。
- レビューと設定：`prepare_take_review`、`review_take`、Provider / Workflow 検出ツール。

E2E 検証には Mock を使用してください。待機方式、バッチ、複数 Agent、キャンセル、再起動、プロジェクト横断の検証は [非同期レンダリング信頼性ガイド](render-reliability.ja.md) にあります。
