# H3Mise Agent MCP ガイド

[English](agent-mcp.md) · [中文](agent-mcp.zh.md)

H3Mise は追加依存のないローカル MCP stdio ブリッジを提供します。Codex などの MCP Agent が、プロジェクト読み取り、一括同期（`sync_project_spec`）、DirectorPlan、Prompt コンパイル、Preflight、バッチレンダリング、可逆な Take 選択・タイムライン書き出しを行えます。有料レンダーにはユーザーの明示的な承認と、その呼び出しでの `confirmPaid: true`（およびバッチでは `expectedJobs`）が必要です。Mock には確認不要で利用できます。API Key の受け渡し、Take 削除、プロジェクト削除は開放されていません。`H3MISE_MCP_PROFILE=compact` を設定すると、主要 10 ツールと `h3mise_call` のみの省トークン構成になります。

## 同梱作品を試す

`install_demo({demoId:"last-film-reel"})` は編集用コピーを作成し、ID・タイトル・画面パスのみを返します。開いているプロジェクトを保護するため、切り替え許可を得た場合だけ `force:true` を指定します。`inspect_cut({atSeconds:12})` で第 3 ショットを確認できます。`includePeaks:true` を追加すると、マスターまたはトリム済み素材の振幅を最大 128 個返します。消音中や取得できない場合は空配列です。最終ミックス処理は含みません。revision、clipId、別の takeId を `preview_cut` に渡すと選択を変えずに試せます。

`get_canvas_graph({view:"summary",lane:"shots",limit:6})` は指定レーンのノード概要を返します。compact モードの既定は概要です。全体はページ指定なしで `view:"full"` を使います。`inspect_shot({shotId,view:"summary"})` で前後のショット ID と選択状態を確認できます。`inspect_mv({view:"sections"})` の連続区間は 0 起点で `from` と `to` の両端を含みます。次ページの `offset` に `nextOffset` を渡します。各ページは最大 12 件です。

## 外部動画の読み込みと試写

1. `import_video_batch({directory:"/絶対パス",limit:6})` で直下のファイルを自然順に確認します。最大 12 件で、同じページに `apply:true` と返された `projectId,episodeId` を指定して読み込み、`offset:nextOffset` で進みます。`items:[{path,group},{path,shotId}]` も使用できます。mode は `auto`、`folder`、`file` です。同一エピソード内の重複をスキップし、元動画と取り込んだテイクを保持します。生成は実行しません。
2. `inspect_dailies({filter:"pending"})` でグループ、`inspect_dailies({shotId})` でテイクを取得します。既定 6 件、最大 12 件です。個別確認には `prepare_take_review` を使います。`decide_take({projectId,episodeId,takeId,expectedSelected,expectedStatus,action:"select"})` に直前の選択 ID または null と現在のテイク状態を渡します。既存の選択を置換するには `allowReplace:true` が必要です。関連する全クリップに反映します。除外・復元には `reject`、`restore` を使います。
3. `select_single_takes({projectId,episodeId,takeIds})` は確認済みの `single` ID を最大 24 件受け付け、変更があれば全体を中止します。`quick_build_timeline({projectId,episodeId,compact:true})` は件数と取り消し ID を返します。採用・除外・配置は `undo_change_set({changeSetId})` で取り消せます。

## 原曲から編集可能な MV を作成

1. 空の単一エピソードで `import_media_path` により曲を読み込み、`plan_mv({assetId,title,locale:"ja"})` を実行します。concept、lyrics（区間付き TXT、SRT、VTT、LRC または行ごと）、bpm、pace、performance（0–100）、pictures、portrait、vocal（同期済みのフル尺ボーカル）は任意です。`wait_background_job({jobId})` で完了を確認します。
2. `inspect_mv` は既定 5 件、最大 12 件です。nextOffset でページを進め、必要時に `view:"lyrics"` や `details:true` を使います。波形やメディアは返しません。`edit_mv({revision,cuts:[{index:2,start:9.5}],lineEdits:[{index:1,at:4.8}]})` は新しい版を返します。`operations:[{splitAt:6},{mergeIndex:3}]` は添字指定の編集より先に順番に実行します。添字は 0 始まり。各カットは 2〜15 秒、24 fps です。再構成には現行 revision が必要で手動編集が置き換わります。
3. `prepare_ai_action` の `write_mv` に `{revision}` を渡し、曲の特徴と歌詞から物語・人物・章を作成します。確認後に `apply_ai_result` の persist を true にし、result.saved.revision を取得します。`inspect_mv({view:"script"})` で脚本のみ取得できます。`direct_mv` に `{revision,offset:nextDirection}` を渡し、最大 8 カットの index、actor（歌唱は 0）、scene、camera、direction を順に返します。新しい版で nextDirection が -1 になるまで続けます。
4. `mv_production({})` でワークフローを確認します。`edit_mv` で portrait と vocal を指定するか、ローカル Demucs で `separate_mv_vocals({revision})` を実行します。歌唱には原音再利用に正式対応し、音声で長さを決める Ref2VA が必要です。

   `inspect_mv({view:"review",code:"tail"})` で語尾の切れを確認します。code を省略すると全項目を取得できます。narrativeId と performanceId を指定すると画像枠も確認できます。`view:"timing"` で調整案を確認し、`edit_mv({revision,alignPhrases:true})` の後で再確認します。`lineEdits:[{index:3,end:18.6}]` は秒単位で終点を設定し、null で推定に戻します。`portraits:[{actor:1,image:"asset-id"}]` で人物画像を指定し、`cuts:[{index:4,actor:1,coActors:[0]}]` で人物 1 と 0 を同時に映します。空配列で名前の推定を解除できます。`sections:[{from:0,to:5,section:"intro"}]` は両端を含みます。準備後、開始前に `view:"checks"` を code と level で絞り、nextOffset でページを進めます。

5. `prepare_mv_production({revision,providerId,megapixels:0.6,narrativeId,performanceId})` で登録し事前チェックします。`wait_background_job` で blocked、issues、pilot、費用、expectedJobs を確認します。費用の承認後のみ `start_mv_production({token,expectedJobs,confirmPaid:true})` を実行します。Mock は費用の確認不要です。トークンは 15 分間で 1 回限りです。`mv_production({runId})` で進捗を確認し、重複送信を避けます。
6. pilot の場合は pilotTake を確認し、承認した frameAt（秒）と pilotTake を再チェック時に指定します。残りのカットには改めて承認が必要です。exportPath と口の同期を確認してください。`build_mv` の local と shots も引き続き利用できます。

## AI スクリプターとカットの連続性

- `list_continuity_joins` の既定は 6 件、最大 20 件です。filter と offset で絞り込み、変更後に再取得します。後のクリップ ID が境界を示します。`scan_continuity` は全編、または clipId と version を渡して 1 箇所をローカル検査します。`wait_background_job` で取得・再利用・失敗件数を確認できます。
- `inspect_continuity_join` に clipId と version を渡し、画像パス、指摘、reviewVersion を取得します。これら 3 つの識別子と locale "ja" を body とし、`prepare_ai_action` の `review_join` を paths モードで実行します。全画像を確認した場合のみ `apply_ai_result` に JSON、persist true、vision の mode "multimodal" と実際の imageCount を渡してください。テキストだけでは画像の判定を保存できません。
- `decide_continuity` に上記 3 つの識別子を渡し、findingId と decision（confirmed、ignored、open）、400 文字以内の note、または reviewed を指定します。変更後は再取得してください。確認済みの問題は再推論で削除されません。テイクや連続性台帳は変わりません。試写は `inspect_cut` から始めます。コンパクトモードでは `h3mise_call` で "continuity" を検索します。

## テイクの比較と部分修正

- `inspect_cut` に `atSeconds` または `clipId` を指定します。重なりは後のクリップに属します。候補は既定で 5 件、最大 12 件です。`nextOffset` を `offset` に渡します。修正時のみ `includePrompt: true` を指定します。
- `preview_cut` に `revision` を渡すと全編、`clipId` を加えると前後のカットも確認できます。比較候補には `takeId` と任意の `trimIn` を追加します。`wait_background_job` で `job.result.absolutePath` を取得します。`offset` は全編内の開始秒、`focus` はプレビュー内の対象カットの開始秒です。
- 確認後に同じ引数を `replace_cut` に渡します。同一ショットの全クリップを置換し、開始位置の調整は指定したクリップだけに適用します。素材不足や編集の競合時は中止します。`changeSetId` を `undo_change_set` に渡して取り消せます。
- 修正には `create_revision_prompt` で `sourceTakeId` と `compact: true` を指定します。有料生成には事前チェックと明示的な承認が必要です。コンパクトモードでは `h3mise_call({discover:"_cut"})` で検索します。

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
