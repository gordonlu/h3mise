# H3Mise desktop preview

## 中文

**分享给无法访问 GitHub 的用户**　运行 `pnpm run package:desktop --portable` 生成预编译 ZIP。在 Linux 和 macOS 上打包需要 `zip` 命令。收到文件的人需要 Node.js 22.13+ 和 FFmpeg，无需 Git、pnpm 或在线安装项目依赖。解压后按 `START.txt` 启动，包内附有短剧示例和 `MV_STARTER_KIT`。

建议把归档和对应的 `.sha256` 作为 Release 附件，另将同一份文件同步到维护者管理的国内下载渠道。构建产物保留在 `artifacts/desktop/`，不提交到 Git。发布前在目标系统上解压试跑，分别验证短剧、MV 和视频处理。两种打包方式都不会自动上传。

在目标平台用 Node.js 22.13 或更新版本以及项目固定的 pnpm 安装依赖。安装好 FFmpeg 和 ffprobe，确保两者都能从命令行启动。运行 `pnpm run package:desktop`。命令会先检查类型、MCP、本地 API、三语文案及插值，再构建界面和本地服务。失败会中止本轮打包。

归档和 SHA-256 校验文件在 `artifacts/desktop/build-*/`。预览包使用本机 Node，可在相同平台和架构的兼容系统上测试。解压到可写目录，启动 `H3Mise.sh`、`H3Mise.command` 或 `H3Mise.bat`。浏览器连接本地服务，使用时保持终端窗口打开。默认工程目录仍为 `~/.h3mise`，测试时可另设 `H3MISE_HOME`。

这是未签名的本地预览包。已在 Linux x64 上实测，其他平台需要分别构建和验证。使用系统 FFmpeg 与 ffprobe。没有自动发布步骤。

## English

Run `pnpm run package:desktop --portable` for a prebuilt ZIP using system Node.js 22.13+ and FFmpeg. Packaging on Linux or macOS requires `zip`. Recipients can follow `START.txt` without accessing GitHub or npm. The archive includes examples and `MV_STARTER_KIT`. Test on each target platform. Distribute the archive and its `.sha256` as release assets or mirror the same pair outside GitHub. Keep binaries out of Git.

Install the locked dependencies on the target system with Node.js 22.13+ and the pinned pnpm. Put FFmpeg and ffprobe on PATH. Run `pnpm run package:desktop` to check types, the API and MCP bridge, translations and placeholders, then build the server, UI and archive. The resulting archive and SHA-256 file live under `artifacts/desktop/build-*/`.

Extract to a writable folder on a compatible system of the same architecture. Start `H3Mise.sh`, `H3Mise.command` or `H3Mise.bat`. The included Node runtime serves the interface to your browser. Keep the terminal open. Projects use `~/.h3mise` unless you set `H3MISE_HOME`. The unsigned preview has been tested on Linux x64. Build and verify other targets separately. The build does not publish anything.

## 日本語

`pnpm run package:desktop --portable` でビルド済み ZIP を作成できます。Linux と macOS での作成には `zip` が必要です。利用者は Node.js 22.13 以降と FFmpeg を用意し、同梱の `START.txt` に従ってください。起動時に GitHub や npm への接続は不要です。サンプルと `MV_STARTER_KIT` も同梱します。対象環境ごとに検証し、アーカイブと `.sha256` は Git に含めず Release 添付ファイルや別の配布先で共有します。

対象環境に Node.js 22.13 以降と指定版 pnpm で依存関係をインストールし、FFmpeg と ffprobe にパスを通します。`pnpm run package:desktop` は型、API、MCP、3 言語のキーと変数を確認した後、サーバーと画面をビルドします。アーカイブと SHA-256 は `artifacts/desktop/build-*/` に保存されます。

同じ OS と CPU の互換環境で書き込み可能な場所に展開し、`H3Mise.sh`、`H3Mise.command`、または `H3Mise.bat` を実行します。同梱 Node でローカルサーバーを起動し、ブラウザーで使います。起動したターミナルは開いたままにしてください。保存先は既定で `~/.h3mise` です。`H3MISE_HOME` で変更できます。未署名のプレビュー版で、Linux x64 でのみ検証済みです。自動公開は行いません。

## MCP stdio

Use absolute paths to the extracted runtime and bridge. Windows uses `node.exe`.

```json
{
  "mcpServers": {
    "h3mise": {
      "command": "/absolute/path/H3Mise/runtime/node",
      "args": ["/absolute/path/H3Mise/tools/h3mise-mcp.mjs"],
      "env": { "H3MISE_MCP_PROFILE": "compact" }
    }
  }
}
```
