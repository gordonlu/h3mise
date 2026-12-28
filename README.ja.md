<p align="center">
  <img src="docs/images/h3mise-readme-banner.png" alt="H3Mise — Local-first AI 映像制作ワークスペース" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-f4511e" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.13-339933" alt="Node.js 22.13 or newer">
  <img src="https://img.shields.io/badge/local--first-yes-f4511e" alt="Local-first">
  <a href="docs/agent-mcp.ja.md"><img src="https://img.shields.io/badge/MCP-ready-2563eb" alt="MCP ready"></a>
</p>

<p align="center">
  <a href="README.md">中文</a> · <a href="README.en.md">English</a> · <strong>日本語</strong>
</p>

# H3Mise — ショットから組み立てる AI 映像編集

前後のつながりを再生しながらテイクを比較。AI スクリプターで連続性を確認でき、曲から MV を設計することもできます。素材・プロジェクト・履歴は手元に保存されます。

[ソースから起動](START_HERE.md) · [デスクトップ版のビルド](docs/desktop-preview.md) · [エージェント接続](docs/agent-mcp.ja.md)

![実際の編集画面で第 3 ショットのテイクを比較](docs/screenshots/reel-editor.png)

**1 分で試す**　ようこそ画面で「編集を試す」を選ぶと、短編『最後のフィルム』の編集用コピーが第 3 ショットで開きます。Take 10 を選び、「A/B 比較」で B のプレビューを準備して、前後を続けて再生します。差し替え後も元に戻せます。全 8 ショット、14 テイク。API キーは不要です。

## 制作事例（Showcase）

[![AI Agent × H3Mise で制作したフル MV「長階有尽」— Bilibili で視聴](docs/images/showcase-changjie-youjin.jpg)](https://www.bilibili.com/video/BV1Wv4M6vEuc)

- **《让 AI Agent 做一支完整 MV No.2｜长阶有尽》**（[Bilibili で視聴](https://www.bilibili.com/video/BV1Wv4M6vEuc)）  
  AI エージェントが H3Mise を操作して物語・ショット・連続性まで一貫制作したフル尺 MV（RunningHub × MiniMax H3 + Suno）。RunningHub クリエイターコンテスト **「潜力創作者賞」** 受賞（`Gordon_MiniMax`、[受賞者一覧](https://runninghubcncreator.apps.vibex.cn/winners)）。
- **1 曲から MV を作る**：[MV スターターキット](MV_STARTER_KIT/en/README.md) には初心者向け手順、RunningHub 叙事・原音声リップシンク用ワークフロー、ノードマッピング、歌唱プロンプト、白紙テンプレートが揃っており、自分の素材とアカウントですぐ始められます。

## 動画の一括読み込みとクイックレビュー

**クイックレビュー**（`/shots/review`）で動画またはフォルダーを選びます。MP4、MOV、WebM に対応し、1 本 500 MB までです。再生はブラウザーのコーデックに依存します。`海辺_v1` と `海辺_take02` は同一ショットになります。フォルダー別・ファイル名別に切り替え、グループ名の編集で結合・分割したり、行ごとに既存ショットを指定したりできます。同じエピソードで一括読み込み済みの同一内容はスキップします。元ファイルは保持します。

**スペース** で再生・一時停止、**← →** でテイク切替、**↑ ↓** でショット移動、**S** で採用、**R** で除外・復元、**Z** でレビュー操作を取り消します。サムネイル一覧でホバー再生やページ内の単一テイクの一括採用ができます。「タイムラインへ追加」はこのエピソードで未配置の選択済みショットを追加します。

## 1 曲から編集可能な MV を作成

空のプロジェクトで「ミュージックビデオ」(`/mv`) を開き、2 秒〜20 分の曲と LRC または歌詞を読み込みます。「AI で全編を構成」は推定テンポ・強弱・構成と歌詞をプロジェクト AI または接続中の Agent に送ります。脚本作成時に音声ファイルは送信しません。物語・人物・章を確認し、波形を聴きながらカットとカメラを編集します。最大 8 カットずつ保存します。推定時刻は試聴して調整してください。

RunningHub の物語用と歌声同期用のワークフローを選びます。写真を指定するか、配役用の 1 カットを承認して顔が明瞭なフレームを選択します。同期済みのボーカルをアップロードするか、Demucs を導入し、htdemucs を含むローカルモデルの場所を `H3MISE_DEMUCS_REPO` に指定します。モデルは自動取得しません。歌唱には画像と音声入力があり、外部の尺指定がなく、原音再利用に正式対応する `audioReuse=copy` の Ref2VA が必要です。各歌唱カットに 2〜14 秒の原速音源を渡します。事前チェック後、件数を確認して送信します。選択・原曲に合わせた編集・検査・出力まで進みます。口の同期は再生して確認してください。

チェック画面で歌い出し・語尾のずれと人物画像の不足を確認できます。区間付き TXT（`00:03.20–00:06.80 歌詞`）、SRT、VTT に対応します。開始時刻だけの LRC ではボーカルの休止や次の行から終点を推定します。原曲とボーカルを切り替え、境界の前後 2 秒を試聴し、調整案を確認して保存してください。人物ごとに画像を設定し、同じショットの共演者を選びます。制作前にワークフローの画像枠も確認できます。

Mock は動作検証用です。ローカルのビジュアライザーや制作データのみの登録も選べます。[MCP ガイド](docs/agent-mcp.ja.md)をご覧ください。

## AI エージェントに任せる（設定不要 / MCP）

下のブロックをコーディングエージェント（Antigravity / Codex / Claude Code / Cursor / opencode など）に送るだけで、[AGENTS.md](AGENTS.md) のプロトコルに従いプロジェクト作成から生成まで進行し、有料レンダーの前には必ず費用・件数・パラメータを確認します：

```text
AGENTS.md を読んでください：https://github.com/gordonlu/h3mise/blob/master/AGENTS.md
そのプロトコルに従い、H3Mise で次のテーマの動画を制作してください：____。
推論はあなたが担当（prepare/apply 委任プロトコル）。有料レンダー送信前に費用・件数・パラメータを示し、承認を待つこと。
```

60 カット超の大型プロジェクトを MCP で操作する場合は、`pnpm mcp` で追加依存なしのローカル stdio ブリッジを起動します（`H3MISE_MCP_PROFILE=compact` を設定すると主要 10 ツール + `h3mise_call` 動的呼び出しのみに絞り、初期スキーマトークンを約 90% 削減します）。詳細は [Agent MCP 日本語ガイド](docs/agent-mcp.ja.md) を参照してください。

## こんな用途に / これは何ではないか

**向いている用途：**
- RunningHub・ComfyUI・外部ツール取込を組み合わせて 1 本の長尺 AI 映像を作り、プロジェクト状態をローカルに一元化したい。
- 1 Shot あたり複数の Take を生成し、上書きではなく履歴・品質確認・選択根拠を保持したい。
- 数日間にわたる制作や Agent による 60 カット MV 制作で、即時再開・影響範囲のみの再生成・計画ロック・安全な取り消しを使いたい。
- プロジェクト・素材・監督上の判断をローカル（`H3MISE_HOME`）に保ち、クラウドに縛られたくない。

**対象外：**
- **映像生成モデルではありません**：画質向上やモデル固有の抽選性の解消を約束するものではありません。
- **ComfyUI の代替ではありません**：ノードグラフ実行は ComfyUI が担い、H3Mise は Render Provider として統合します。
- **プロ仕様の NLE ではありません**：非破壊トリミング・トランジション・ルック・FFmpeg 書き出しで仕上げますが、高度な編集は専用ソフトに委ねます。

## 主な機能

### 1. Studio ノードキャンバスと作品データモデル
- **制作台 Studio（デフォルト入口 `/studio`）**：ストーリー → ビート → 絵コンテ → ショット → テイク → タイムライン → 書き出しを 1 枚のズーム可能なスイムレーンキャンバスに投影。配線は既存ドメイン操作を実行し、キャンバスは配置・ビューポート・メモのみ保存するためレイアウト削除でも作品データは失われません。複数話プロジェクトは `/studio/series` で一覧管理。ディスクキャッシュ縮略図と操作中スロットリングで大規模プロジェクトでも軽快に動作します。
- **Shot と Take の厳格な分離**：Shot は監督意図を保持し、生成のたびに不変の新 Take を作成（外部生成動画も Candidate Take として取込可能）。
- **物語骨格・監督スタイル・任意 Storyboard**：3/6/9 セグメント物語骨格（標準で既存 Beat を原地再構成）、汎用監督属性へのスタイル翻訳、ページ分割対応の任意 Storyboard、参考映像分解、Shot Composer 2D ステージングを搭載。

### 2. Agent バッチ制作・MCP・ガバナンス
- **高速 Agent オーケストレーション**：`get_production_cockpit` は省トークンな `format=tsv|compact` と `onlyActionable=1` に対応。`sync_project_spec` はストーリー・Beat・一括 Shot 設定・素材・ファンアウトバインド・Prompt・任意 Preflight を **1 回の呼び出し** で宣言的に同期。`run_agent_pipeline` は選片→タイムライン組立→Film Check→書き出しを 1 回で連続実行します。
- **変更監査と安全な取り消し（ChangeSet Undo）**：Agent / UI のすべての変更を追記専用 ChangeSet に記録し、競合検知付きで安全に逆適用。生成済み Take・レンダータスク・書き出しファイルは取り消しで削除されません。
- **影響分析と局所リメイク**：Prompt の二重署名・参照バインド時刻・尺を決定論的に比較し、影響を受けた Shot（`regenerate` / `recheck` / `review`）だけを局所的に再生成します。
- **レビュー可能な制作計画とユーザーロック**：**Agent ワークベンチ** で計画項目を編集・ロックでき、以後の Agent マージは手動編集・ロック済み項目を上書きしません。承認スナップショットにより入力変化を `staleFields` として自動検知します。

### 3. 差し替え可能な Provider・マルチワークフロー・有料保護
- **差し替え可能なバックエンド**：**RunningHub AI App**（中国大陸 `runninghub.cn` と海外 `runninghub.ai` を明示分離）、**ComfyUI Local**（`workflow_api.json`）、オフライン **Mock Provider** に対応。
- **マルチワークフロー制御**：メイン（`t2va`/`ref2va`/`vref2va`）、前後フレーム専用 Frame App（`i2va`/`l2va`/`fl2va`）、独立 `faceswap` ワークフローを分離管理でき、Shot 単位の `workflowId` 固定による並行実行に対応。`0.6–2.0736 MP` 段階および RunningHub ポイント（POINT）課金記録もサポート。
- **有料タスクの徹底保護**：実レンダリング前にローカル Preflight・アクティブタスクロック・能力検証・明示承認（バッチ有料送信は `confirmPaid: true` と正確な `expectedJobs` が必須）を実施。永続化レンダーキューは再起動後も既存タスクを復旧・照合し、二重課金を防ぎます。詳細は [非同期レンダリング信頼性ガイド](docs/render-reliability.ja.md)。

### 4. オーディオライン・連続性・プロジェクト横断ライブラリ
- **オーディオライン（Audio Line）**：プロジェクト単位のマスター/ボーカル参照。無音区切り提案、任意ローカル Whisper/ASR 文字起こし、Shot ごとの歌詞バインド、書き出し時のマスター音声差し替えに対応。
- **連続性ファースト**：人物・生物・小道具・乗り物・シーンのアセットと `CharacterState` 衣装/状態管理、Selected Take 最終フレームの連続性引き継ぎ、`previous_take` フレームチェーン連携。
- **プロジェクト横断再利用ライブラリ（`/library`）**：Home 単位のグローバルライブラリにキャラ・シーン・衣装・素材・Prompt・制作プランを公開し、別プロジェクトへ独立コピーとして取り込めます。詳細は [再利用ライブラリガイド](docs/reuse-library-guide.md)。

### 5. ローカル仕上げと書き出し
- **AI スクリプター**。クリップが 2 本以上あるタイムラインで「AI スクリプター」→「全編をローカル検査」を選択します。境界の静止画、人物資料、記録を比較し、前後の再生、問題の確認や除外、テイクの試写ができます。画像対応 AI は確認後に 1 箇所または最大 6 箇所ずつ実行します。推論料金が発生する場合があります。結果は目視で確認してください。
- **テイクの比較と部分修正**。タイムラインの「全編を確認」で一時停止し、再生位置のテイクを比較できます。クリップから直接「テイクを試す」こともできます。素材の開始位置を調整し、B 版を作成して前後のカットを含めて比較します。置換後も同じショットを使う全クリップの順序、長さ、トランジション、色と音声設定を保持し、取り消しも可能です。
- 非破壊のクリップトリミング・トランジション・ラウドネス正規化・ホワイトリスト制ルック（`cinematic` / `warm_film` / `bleach_bypass`）。
- ローカル FFmpeg 書き出し前に決定論的 **Film Check** ゲートを実行。
- ローカル SQLite（`node:sqlite`）+ フォルダ構成とタブ間プロジェクトロックで安全に運用。

## Good Boy 同梱サンプル

約 40 秒のシットコム作品 **Good Boy**（完全なストーリー、人物・ボーダーコリー素材、シーン参考、Shot 設計、連続性データ）を同梱。「プロジェクト」画面から 1 クリックでローカルに複製し、Mock で無料体験できます。

![Good Boy ストーリー計画](docs/screenshots/story.png)

![人物・生物・シーンのアセット](docs/screenshots/assets.png)

## クイックスタート

### ワンクリック起動（推奨）

npm 同梱の [Node.js 22.13+](https://nodejs.org/) を導入し、展開後以下を実行します：
- **Windows**：**`start.bat`** をダブルクリック
- **macOS**：**`start.command`** を開く
- **Linux**：**`sh start.sh`** を実行

依存関係と UI を自動構築してブラウザを開きます。API Key なしでも Mock デモで体験可能。詳細は [入門・トラブル解決](START_HERE.md) を参照してください。

### 開発者向け手順・運用 CLI

Node.js ≥ 22.13 と FFmpeg（`ffmpeg` / `ffprobe` が `PATH` にあること）が必要です：

```bash
pnpm install

# 開発モード（API :4789 と Web :5188 を並行起動）
pnpm dev

# 本番ビルドと起動
pnpm build
pnpm start

# 冪等な運用 CLI（スクリプト・Agent 向け推奨）
node scripts/h3mise.mjs up --json
node scripts/h3mise.mjs status --json
node scripts/h3mise.mjs doctor --json
```

> Windows PowerShell では `corepack enable && corepack prepare pnpm@11.7.0 --activate` で pnpm を有効化できます。既定データディレクトリは `%USERPROFILE%\.h3mise` で、ローカル絶対パスおよび `\\server\share\...` 共有パスに対応します。ローカル GPU 実行は [ComfyUI ガイド](ComfyUI.md) を参照してください。

## 設定と MCP

大半の設定は **設定** ページで完結し、JSON の手編集や `.env` のコミットは不要です。

| 設定項目 | 説明 |
| --- | --- |
| **RunningHub 地域** | 中国大陸（[runninghub.cn](https://www.runninghub.cn/)）または海外（[runninghub.ai](https://www.runninghub.ai/)）を最初に選択。アカウント・Key・全 AI App は同一地域に統一 |
| **RunningHub API Key** | 設定画面または `RUNNINGHUB_API_KEY` 環境変数で保持。ステータス API は平文キーを返しません |
| **動画 / Frame / 顔交換 App** | App ID を登録してノード検出（`apiCallDemo`）を実行。各ワークフローは独立したマッピングと検証状態を保持 |
| **Storyboard 生図 App** | 任意の独立有料画像ワークフロー。同じ Key を共有しつつマッピングと費用見積を個別管理 |
| **ComfyUI Local** | API Format の `workflow_api.json` を取り込みローカルノードを検出（[ComfyUI.md](ComfyUI.md)） |
| **内蔵 AI / 任意 ASR** | `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL`（OpenAI 互換）、任意の `ASR_BASE_URL` / `ASR_MODEL` またはローカル `whisper` |

任意環境変数：`PORT`（既定 `4789`）、`H3MISE_HOME`（既定 `~/.h3mise`）、`H3MISE_PROVIDER=mock|runninghub|comfyui`、`H3MISE_SERVE_WEB=0`、`H3MISE_MCP_PROFILE=full|compact`。

**MCP ブリッジ**：`pnpm mcp` でローカル stdio MCP サーバーを起動できます。ツール一覧、60 ショットバッチ運用、Codex 設定例は [Agent MCP ガイド](docs/agent-mcp.ja.md) に記載。有料レンダーは必ず明示承認（`confirmPaid: true` + `expectedJobs`）を要求し、API Key 参照や Take・プロジェクト削除は開放していません。

## ページ一覧

- **制作台 Studio（既定入口 `/studio`）**：全工程ノードキャンバスとシリーズ一覧（`/studio/series`）。
- **ストーリー（`/story`）**：本文・物語骨格・オーディオライン区切り・StoryBeat 管理。
- **Storyboard（`/storyboard`）**：任意の無料テキスト絵コンテとページ別確認付き生図。
- **Shot（`/shots`）**：Shotboard・Director Desk・Shot Composer 2D ステージング。
- **アセット（`/assets`）**：人物・生物・シーン・小道具・乗り物・キャラクター状態・参照バインド。
- **再利用ライブラリ（`/library`）**：プロジェクト横断のアセット・Prompt・制作プラン共有。
- **ワンクリック制作・Agent ワークベンチ（`/production`）**：進行総覧、自動制作照合、計画ロック、影響分析、変更取り消し。
- **参考映像分解（`/reference-breakdown`）**：ローカル動画のシーン分解と参考ノート。
- **タイムライン（`/timeline`） & クイック編集（`/quick-edit`）**：トリミング・トランジション・ルック・Film Check・FFmpeg 書き出し。
- **設定（`/settings`）**：Provider 地域、ワークフロー検出、監督スタイル、内蔵 AI、環境診断。

## リポジトリ構成と技術スタック

```text
shared/          # Server / Web 共通ドメイン型、キャンバス規則、決定論的レーン配置
server/          # Node + Hono + node:sqlite + FFmpeg + Provider + RenderQueue + Agent 層
web/             # Vue 3 + TypeScript + Vite + Vue Flow フロントエンド
tools/           # 追加依存なしローカル MCP stdio ブリッジ（h3mise-mcp.mjs）
scripts/         # ワンクリック起動、運用 CLI、信頼性 / E2E 検証スイート
demo/            # 同梱サンプルプロジェクト（Good Boy / Last Film Reel）
skills/          # H3 演出・脚本スキルパック
MV_STARTER_KIT/  # 楽曲から MV 制作を始めるスターターキット
```

技術スタック：Vue 3 + TypeScript + Vite + Vue Flow · Node.js 22 (`node:sqlite`) + Hono · FFmpeg · SSE · MCP stdio

## H3 プロンプト・スキルリソース

- [h3skills.com](https://www.h3skills.com/)：MiniMax H3 プロンプトおよび演出技法集。
- [awesome-minimax-h3-skills](https://github.com/gordonlu/awesome-minimax-h3-skills)：外部 AI やエージェント向けオープンソースのスキル・プロンプト集。

## License

H3Mise は [MIT License](LICENSE) でオープンソース公開されています。Copyright © 2026 Gordon.
