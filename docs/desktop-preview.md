# H3Mise desktop preview

## 中文

**Windows 10/11 x64**　选择文件名以 `win32-x64.zip` 结尾的包，右键「全部解压」，在解压后的目录双击 **`H3Mise.bat`**。启动窗口会显示本机地址，保持窗口打开，退出时按 `Ctrl+C`。Node.js、FFmpeg、ffprobe、示例短片和 MV 教程都在包内。启动时不下载依赖，不改系统 PATH。不要把启动文件单独移到桌面。

**其他系统**　同平台桌面包自带 Node.js，运行 `H3Mise.sh` 或 `H3Mise.command`。`portable.zip` 需要系统安装 Node.js 22.13+，按 `START.txt` 启动。这些版本另需安装 FFmpeg 和 ffprobe。

项目默认保存在 `~/.h3mise`，可用 `H3MISE_HOME` 更改。不要将个人项目或密钥放进分发包。本地预览包未签名。Windows x64 包已在 Linux 的 Wine 环境下做兼容性检查，原生 Windows 验收请运行下方测试。

## English

**Windows 10/11 x64** — Choose the archive ending in `win32-x64.zip`, select **Extract All** and double-click **`H3Mise.bat`**. Keep all files together. Leave the terminal open. Press `Ctrl+C` to stop. Node.js, FFmpeg, ffprobe, the sample film and MV guides are included. Launch requires no package downloads or system PATH changes.

**Other builds** — Start a matching desktop package with `H3Mise.sh` or `H3Mise.command`. For `portable.zip`, install Node.js 22.13+ and follow `START.txt`. These builds use system FFmpeg and ffprobe.

Projects default to `~/.h3mise` unless you set `H3MISE_HOME`. Keep project data and keys out of distributed archives. Previews are unsigned. The Windows x64 ZIP has been exercised under Wine on Linux. Run the smoke test below on native Windows before publishing.

## 日本語

**Windows 10/11 x64**　ファイル名が `win32-x64.zip` で終わる ZIP を右クリックして「すべて展開」を選び、展開先で **`H3Mise.bat`** をダブルクリックします。起動ファイルだけを移動しないでください。端末は開いたままにし、終了時に `Ctrl+C` を押します。Node.js、FFmpeg、ffprobe、短編サンプル、MV ガイドを同梱しています。起動時のダウンロードやシステム PATH の変更は不要です。

**その他の配布版**　対応するデスクトップ版は `H3Mise.sh` または `H3Mise.command` で起動します。`portable.zip` には Node.js 22.13 以降が必要です。`START.txt` をご覧ください。これらの版では別途 FFmpeg と ffprobe が必要です。

プロジェクトは標準で `~/.h3mise` に保存されます。`H3MISE_HOME` で変更できます。プロジェクトやキーは配布しないでください。プレビュー版は未署名です。Windows x64 版は Linux 上の Wine で動作確認済みです。公開前に Windows 実機でも以下のテストを行ってください。

## MCP stdio

先打开 H3Mise，将两个路径都改为解压后的绝对路径。`--compact` 只列出 10 个入口，其他操作由 `h3mise_call` 按需查询。

Start H3Mise, then replace both paths with absolute paths. `--compact` lists 10 entry points. Discover more tools with `h3mise_call`.

先に H3Mise を起動して、両方のパスを展開先の絶対パスに変更します。`--compact` で公開ツールを 10 個に絞り、`h3mise_call` で残りを検索できます。

```json
{
  "mcpServers": {
    "h3mise": {
      "command": "C:/Apps/H3Mise/runtime/node.exe",
      "args": ["C:/Apps/H3Mise/tools/h3mise-mcp.mjs", "--compact"]
    }
  }
}
```

macOS / Linux desktop builds use `runtime/node`. For portable builds use your installed Node.js.

## Building and checking release archives

Use the pinned pnpm and Node.js 22.13+ with the locked dependencies installed. All targets run type checks, API, MCP and locale tests and a production build. Output and checksums go in `artifacts/desktop/build-*/`. Nothing is uploaded automatically.

| Command | Output |
| --- | --- |
| `pnpm run package:windows` | Windows x64 ZIP, including Node.js and video tools, also buildable on Linux and macOS |
| `pnpm run package:desktop` | Host desktop build. Windows x64 uses the same bundle as above |
| `pnpm run package:desktop --portable` | ZIP requiring host Node.js and FFmpeg. On Linux and macOS the packager uses `zip` |

Windows packaging uses `curl.exe`, `tar.exe` and Windows PowerShell on Windows, or `curl`, `unzip` and Python 3 on Linux/macOS. The build downloads the pinned [Node.js Windows distribution](https://nodejs.org/dist/v22.24.0/) and [Gyan FFmpeg essentials build](https://www.gyan.dev/ffmpeg/builds/) into `artifacts/runtime-cache/`. Offline builders can prepopulate it with the exact archives named in [windows-bundle.mjs](../scripts/windows-bundle.mjs). Each build checks both SHA-256 digests before using cached files.

Run from the repository root after extracting the ZIP into a new directory on Windows. The test starts the packaged launcher on a temporary port with a separate project home, Mock and only System32 on PATH. It checks the local web UI, H.264/AAC encoding, ffprobe, compact MCP, sample installation and audio peaks.

```powershell
$app = 'C:\QA\H3Mise-0.1.0-preview-win32-x64'
& "$app\runtime\node.exe" scripts/smoke-windows.mjs $app
```

Before publishing, also double-click the launcher in Explorer and verify the browser opens. Keep the packaged runtime notices, including `runtime/LICENSE`, `licenses/FFmpeg-GPLv3.txt`, `licenses/FFmpeg-build.txt` and `licenses/runtime-sources.txt`. Prepare the corresponding source for the bundled GPL build and its linked components for distribution alongside the binary. Publish release archives and matching `.sha256` files outside Git. Mirror the same files for users without GitHub access.
