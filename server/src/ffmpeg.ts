// Local FFmpeg service — PRD §34. All video operations stay on the local
// machine via child_process.spawn. Windows desktop ships its own executables.

import { spawn, execFileSync } from 'node:child_process';
import { access, copyFile, link, mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtime = fileURLToPath(new URL('../../runtime/', import.meta.url));
const bundled = process.platform === 'win32' && process.arch === 'x64'
  && relative(join(runtime, 'node.exe'), process.execPath) === '';
const mediaBinary = (name: 'ffmpeg' | 'ffprobe') => bundled ? join(runtime, name + '.exe') : name;

// ffmpeg 5.1 renamed the vsync selector to `-fps_mode`; older builds (4.x, 5.0.x,
// or `n4.x` tagged builds) only accept `-vsync`. Detect once and reuse the right
// flag so VFR/frame-skip exports work across all versions.
let cachedFpsModeArgs: string[] | null = null;
export function parseFfmpegMajorMinor(versionOutput: string): { major: number; minor: number } | null {
  const match = versionOutput.match(/ffmpeg version\s+n?(\d+)\.(\d+)/i);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}
export function fpsModeArgsForVersion(versionOutput: string): string[] {
  const parsed = parseFfmpegMajorMinor(versionOutput);
  if (parsed && (parsed.major < 5 || (parsed.major === 5 && parsed.minor < 1))) {
    return ['-vsync', 'vfr'];
  }
  return ['-fps_mode', 'vfr'];
}
function fpsModeArgs(): string[] {
  if (!cachedFpsModeArgs) {
    let args = ['-fps_mode', 'vfr'];
    try {
      const version = execFileSync(mediaBinary('ffmpeg'), ['-version'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
      args = fpsModeArgsForVersion(version);
    } catch { /* keep the modern default if probing is unavailable */ }
    cachedFpsModeArgs = args;
  }
  return cachedFpsModeArgs;
}

export interface FfprobeInfo {
  frameCount?: number;
  fps?: number | null;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  hasAudio: boolean;
  audioDurationSeconds: number | null;
  format: string | null;
}

export class FfmpegError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
  }
}

function errorTail(stderr: string): string {
  const lines = stderr.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const tail = lines.slice(-2).join(' | ');
  return tail ? `: ${tail.slice(0, 500)}` : '';
}

function runResult(bin: 'ffmpeg' | 'ffprobe', args: string[], inputLabel?: string, timeoutMs = 600_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(mediaBinary(bin), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new FfmpegError(`${bin} timed out after ${Math.round(timeoutMs / 1000)}s`, stderr));
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new FfmpegError(`${bin} failed to start: ${err.message}`, stderr));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new FfmpegError(`${bin} ${inputLabel ? `(${inputLabel}) ` : ''}exited with code ${code}${errorTail(stderr)}`, stderr));
    });
  });
}

async function run(bin: 'ffmpeg' | 'ffprobe', args: string[], inputLabel?: string, timeoutMs = 600_000): Promise<string> {
  return (await runResult(bin, args, inputLabel, timeoutMs)).stdout;
}

function runBuffer(bin: 'ffmpeg' | 'ffprobe', args: string[], inputLabel?: string, timeoutMs = 60_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(mediaBinary(bin), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new FfmpegError(`${bin} timed out after ${Math.round(timeoutMs / 1000)}s`, stderr));
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => chunks.push(Buffer.from(d)));
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new FfmpegError(`${bin} failed to start: ${err.message}`, stderr));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new FfmpegError(`${bin} ${inputLabel ? `(${inputLabel}) ` : ''}exited with code ${code}${errorTail(stderr)}`, stderr));
    });
  });
}

export interface LoudnessMeasurement {
  integratedLufs: number;
  truePeakDb: number;
  rangeLu: number;
  thresholdDb: number;
  targetOffset: number;
}

/** Parse only the loudnorm measurement object. FFmpeg may print arbitrary
 * media metadata before it; RunningHub videos, for example, carry a truncated
 * `AIGC={...` tag in stderr. Starting at any `{` would swallow that tag and
 * produce invalid JSON with raw log newlines inside a string. */
export function parseLoudnessMeasurement(stderr: string): LoudnessMeasurement | null {
  const matches = stderr.match(/\{\s*"input_i"\s*:\s*"[^"]+"[\s\S]*?"target_offset"\s*:\s*"[^"]+"\s*\}/g);
  if (!matches?.length) return null;
  const raw = JSON.parse(matches[matches.length - 1]!) as Record<string, string>;
  const values = {
    integratedLufs: Number(raw.input_i),
    truePeakDb: Number(raw.input_tp),
    rangeLu: Number(raw.input_lra),
    thresholdDb: Number(raw.input_thresh),
    targetOffset: Number(raw.target_offset),
  };
  return Object.values(values).every(Number.isFinite) ? values : null;
}

export function parseSceneCutTimestamps(stderr: string): number[] {
  const cuts = [...stderr.matchAll(/pts_time:([0-9]+(?:\.[0-9]+)?)/g)]
    .map((match) => Number(match[1]))
    .filter((value) => Number.isFinite(value) && value > 0.02);
  return [...new Set(cuts.map((value) => Number(value.toFixed(3))))].sort((a, b) => a - b);
}

export interface FfmpegCapabilities {
  available: boolean;
  ffmpegVersion: string | null;
  ffprobeVersion: string | null;
}

export class Ffmpeg {
  private filterCache: Promise<Set<string>> | null = null;

  constructor() {}

  /** Filter names compiled into this local FFmpeg build. Homebrew and some
   * minimal builds omit drawtext/gblur; callers must degrade instead of
   * failing the whole export. */
  availableFilters(): Promise<Set<string>> {
    this.filterCache ??= run('ffmpeg', ['-hide_banner', '-filters'])
      .then((stdout) => new Set(
        stdout.split(/\r?\n/)
          .map((line) => /^\s*[A-Z.]{2,3}\s+([a-zA-Z0-9_]+)\s/.exec(line)?.[1])
          .filter((name): name is string => Boolean(name)),
      ))
      .catch(() => new Set<string>());
    return this.filterCache;
  }

  /** Generic raw invocation with our spawn/timeout/error semantics. */
  async runRaw(args: string[], inputLabel?: string, timeoutMs = 600_000): Promise<void> {
    await run('ffmpeg', args, inputLabel, timeoutMs);
  }

  /** Generate a lightweight JPEG thumbnail (first frame for video, scaled image
   * for stills) so canvas views never decode hundreds of full-res assets. */
  async makeThumbnail(inputPath: string, outputPath: string, maxWidth = 320): Promise<void> {
    const width = Math.min(640, Math.max(96, Math.round(maxWidth)));
    await mkdir(dirname(outputPath), { recursive: true });
    await run('ffmpeg', [
      '-y', '-v', 'error',
      '-i', inputPath,
      '-frames:v', '1',
      '-vf', `scale='min(iw,${width})':-2:flags=fast_bilinear`,
      '-q:v', '5',
      outputPath,
    ], `thumb:${inputPath}`, 30_000);
  }

  /** Decode one image to tightly packed RGBA. PNG composers use pngjs instead. */
  async readImageRgba(path: string): Promise<{ width: number; height: number; data: Uint8Array }> {
    const info = await this.probe(path);
    if (!info.width || !info.height) throw new FfmpegError('unable to read image size', '');
    const stdout = await runBuffer('ffmpeg', [
      '-v', 'error',
      '-i', path,
      '-frames:v', '1',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      'pipe:1',
    ], path, 60_000);
    const expected = info.width * info.height * 4;
    if (stdout.length !== expected) throw new FfmpegError(`unexpected image byte length (${stdout.length} != ${expected})`, '');
    return { width: info.width, height: info.height, data: new Uint8Array(stdout) };
  }

  /**
   * Encode a raw RGBA sequence from memory. Callers reuse one frame buffer;
   * each write copies the bytes before yielding.
   */
  async encodeRgbaStream(
    spec: { width: number; height: number; fps: number; frameCount: number; lyrics?: boolean },
    outPath: string,
    produce: (writeFrame: (rgba: Uint8Array) => Promise<void>) => Promise<void>,
  ): Promise<void> {
    if (spec.width % 2 !== 0 || spec.height % 2 !== 0) {
      throw new FfmpegError('ffmpeg rgba encode requires even dimensions', '');
    }
    const expected = spec.width * spec.height * 4;
    await mkdir(dirname(outPath), { recursive: true });
    const args = [
      '-y',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      '-s', `${spec.width}x${spec.height}`,
      '-r', String(spec.fps),
      '-i', 'pipe:0',
      ...(spec.lyrics ? ['-vf', 'ass=lyrics.ass'] : []),
      '-an',
      '-r', String(spec.fps),
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '18',
      '-pix_fmt', 'yuv420p',
      '-movie_timescale', String(Math.round(spec.fps * 1000)),
      '-movflags', '+faststart',
      '-f', 'mp4',
      outPath,
    ];
    await new Promise<void>((resolve, reject) => {
      const child = spawn(mediaBinary('ffmpeg'), args, { windowsHide: true, cwd: spec.lyrics ? dirname(outPath) : undefined, stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        child.kill('SIGKILL');
        reject(error);
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => fail(new FfmpegError('ffmpeg timed out after 600s', stderr)), 600_000);
      child.stderr?.on('data', (d: Buffer) => {
        stderr += d.toString();
      });
      child.on('error', (err) => fail(new FfmpegError(`ffmpeg failed to start: ${err.message}`, stderr)));
      child.on('close', (code) => {
        if (code === 0) succeed();
        else fail(new FfmpegError(`ffmpeg (${outPath}) exited with code ${code}`, stderr));
      });
      const stdin = child.stdin;
      if (!stdin) {
        fail(new FfmpegError('ffmpeg stdin unavailable', stderr));
        return;
      }
      let ending = false;
      stdin.on('error', (err: NodeJS.ErrnoException) => {
        if (ending && err.code === 'EPIPE') return;
        fail(new FfmpegError(`ffmpeg stdin: ${err.message}`, stderr));
      });
      const writeFrame = (rgba: Uint8Array) => new Promise<void>((res, rej) => {
        if (rgba.byteLength !== expected) {
          rej(new FfmpegError('invalid composer frame bytes', stderr));
          return;
        }
        try {
          const ok = stdin.write(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength));
          if (ok) res();
          else stdin.once('drain', () => res());
        } catch (err) {
          rej(err instanceof Error ? err : new Error(String(err)));
        }
      });
      produce(writeFrame).then(() => {
        ending = true;
        stdin.end();
      }).catch((err: unknown) => {
        ending = true;
        stdin.destroy();
        fail(err instanceof Error ? err : new FfmpegError(String(err), stderr));
      });
    });
  }

  async capabilityCheck(): Promise<FfmpegCapabilities> {
    try {
      const [ffmpegOut, ffprobeOut] = await Promise.all([
        run('ffmpeg', ['-version']),
        run('ffprobe', ['-version']),
      ]);
      return {
        available: true,
        ffmpegVersion: ffmpegOut.split('\n')[0] ?? null,
        ffprobeVersion: ffprobeOut.split('\n')[0] ?? null,
      };
    } catch {
      return { available: false, ffmpegVersion: null, ffprobeVersion: null };
    }
  }

  async probe(path: string): Promise<FfprobeInfo> {
    const out = await run(
      'ffprobe',
      [
        '-v', 'error',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        path,
      ],
      path,
    );
    const json = JSON.parse(out) as {
      format?: { duration?: string; format_name?: string };
      streams?: Array<{
        codec_type?: string;
        avg_frame_rate?: string;
        nb_frames?: string;
        width?: number;
        height?: number;
        duration?: string;
      }>;
    };
    const video = json.streams?.find((s) => s.codec_type === 'video');
    const audio = json.streams?.find((s) => s.codec_type === 'audio');
    const [numerator, denominator] = (video?.avg_frame_rate ?? '').split('/').map(Number);
    const fps = denominator ? (numerator ?? 0) / denominator : 0;
    return {
      ...(video?.nb_frames ? {frameCount:Number(video.nb_frames)} : {}),
      fps: Number.isFinite(fps) && fps > 0 ? fps : null,
      durationSeconds: json.format?.duration ? Number(json.format.duration) : video?.duration ? Number(video.duration) : null,
      width: video?.width ?? null,
      height: video?.height ?? null,
      hasAudio: Boolean(audio),
      audioDurationSeconds: audio?.duration ? Number(audio.duration) : json.format?.duration && audio ? Number(json.format.duration) : null,
      format: json.format?.format_name ?? null,
    };
  }

  /** Measure a file or trimmed region for a second-pass EBU R128 loudnorm. */
  async measureLoudness(path: string, start = 0, durationSeconds?: number): Promise<LoudnessMeasurement | null> {
    const args = ['-hide_banner', '-nostats'];
    if (start > 0) args.push('-ss', String(start));
    args.push('-i', path);
    if (durationSeconds !== undefined) args.push('-t', String(Math.max(0.1, durationSeconds)));
    args.push('-map', '0:a:0', '-af', 'loudnorm=I=-16:LRA=11:TP=-1.5:print_format=json', '-f', 'null', '-');
    const { stderr } = await runResult('ffmpeg', args, path);
    return parseLoudnessMeasurement(stderr);
  }

  /** Detect silence intervals for audio-line sentence splitting. */
  async detectSilences(input: string, options?: { noiseDb?: number; minDurationSeconds?: number }): Promise<Array<{ start: number; end: number }>> {
    const noise = options?.noiseDb ?? -35;
    const minDuration = options?.minDurationSeconds ?? 0.35;
    const { stderr } = await runResult('ffmpeg', [
      '-hide_banner', '-nostats', '-i', input,
      '-af', `silencedetect=noise=${noise}dB:d=${minDuration}`,
      '-f', 'null', '-',
    ], input);
    const starts = [...stderr.matchAll(/silence_start:\s*([0-9.]+)/g)].map((match) => Number(match[1]));
    const ends = [...stderr.matchAll(/silence_end:\s*([0-9.]+)/g)].map((match) => Number(match[1]));
    const duration = (await this.probe(input)).durationSeconds ?? 0;
    return starts.map((start, index) => ({ start, end: ends[index] ?? duration })).filter((range) => range.end > range.start);
  }

  /** Convert a production Take once to a common, video-only timebase.
   * Audio is supplied by the song master at the final mux. */
  async conformMusicTake(input:string, output:string, width:number, height:number, seconds:number) {
    const frames=Math.ceil(seconds*24-1e-6);
    const filter=`fps=24:round=up,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
    await run('ffmpeg',['-nostdin','-v','error','-y','-i',input,'-map','0:v:0','-an','-vf',filter,
      '-frames:v',String(frames),'-c:v','libx264','-preset','fast','-crf','18','-pix_fmt','yuv420p',
      '-movie_timescale','24000',output],input);
    if ((await this.probe(output)).frameCount!==frames) throw new Error('mv.shortTake');
  }

  async joinMusicVideos(clips:string[], work:string, output:string, durations:number[]) {
    // Only numbered relative paths enter FFmpeg's safe concat demuxer.
    const lines:string[]=[];
    for (const [i,clip] of clips.entries()) {
      const name='mv-'+i+'.mp4', target=join(work,name);
      await link(clip,target).catch(()=>copyFile(clip,target));
      lines.push('file '+name, 'duration '+durations[i]!.toFixed(9));
    }
    const list=join(work,'mv.ffconcat');
    await writeFile(list,lines.join('\n')+'\n');
    await run('ffmpeg',['-nostdin','-v','error','-y','-f','concat','-safe','1','-i',list,'-map','0:v:0','-c:v','copy',output],'mv');
  }

  /** Bounded mono decode for the local music editor. */
  async musicSamples(input: string): Promise<Buffer> {
    return runBuffer('ffmpeg', ['-nostdin','-v','error','-i',input,'-map','0:a:0','-vn','-t','1201',
      '-ar','8000','-ac','1','-f','s16le','pipe:1'], 'song', 120_000);
  }

  async vocalSlice(input: string, output: string, start: number, duration: number): Promise<void> {
    await run('ffmpeg', ['-nostdin','-v','error','-y','-ss',String(start),'-i',input,'-vn','-t',String(duration),
      '-ar','44100','-ac','1','-c:a','pcm_s16le',output], 'vocal');
  }

  /** Small, fixed-size display envelope. No audio bytes cross the API. */
  async clipPeaks(input: string, at: number, duration: number): Promise<number[]> {
    if (!Number.isFinite(at) || at < 0 || !Number.isFinite(duration) || duration <= 0 || duration > 1200) return [];
    const pcm = await runBuffer('ffmpeg', [
      '-nostdin', '-v', 'error', '-threads', '1', '-ss', String(at), '-i', input,
      '-map', '0:a:0', '-vn', '-t', String(duration), '-ac', '1', '-ar', '4000', '-f', 's16le', 'pipe:1',
    ], input, 15000);
    const peaks = new Array<number>(128).fill(0);
    const samples = Math.max(1, Math.round(duration * 4000));
    for (let i=0; i<samples && 2*i+1<pcm.length; i++) {
      const j = Math.floor(128*i/samples);
      peaks[j] = Math.max(peaks[j]!, Math.abs(pcm.readInt16LE(2*i)));
    }
    return peaks.map(v => Math.round(255*Math.sqrt(v/32768)));
  }

  /** Render a compact waveform PNG for an audio line. */
  async waveformImage(input: string, outPath: string, width = 1200, height = 160): Promise<void> {
    await mkdir(dirname(outPath), { recursive: true });
    await run('ffmpeg', [
      '-y', '-hide_banner', '-v', 'error', '-nostdin', '-i', input,
      '-filter_complex', `showwavespic=s=${Math.max(120, Math.round(width))}x${Math.max(48, Math.round(height))}:colors=#d05a2d`,
      '-frames:v', '1', outPath,
    ], input);
  }

  /** One bounded PNG for timeline evidence. Filter list is internal only. */
  async reviewFrame(input: string, at: number, looks: string[] = [], maxSide: 576 | 1280 = 576): Promise<Buffer> {
    const filters = [...looks, `scale='min(${maxSide},iw)':'min(${maxSide},ih)':force_original_aspect_ratio=decrease`, 'format=rgb24'];
    const bytes = await runBuffer('ffmpeg', [
      '-v', 'error', '-nostdin', '-threads', '2', '-filter_threads', '1',
      '-ss', String(Math.max(0, at)), '-i', input, '-frames:v', '1',
      '-vf', filters.join(','), '-threads', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
    ], input, 30000);
    if (!bytes.length) throw new Error('no frame at trim');
    return bytes;
  }

  /** Extract one frame at `at` seconds into `outPath` (jpg). */
  async extractFrame(input: string, outPath: string, at = 0, size?: string): Promise<void> {
    await mkdir(dirname(outPath), { recursive: true });
    const args = ['-y', '-ss', String(at), '-i', input, '-frames:v', '1', '-q:v', '2'];
    if (size) args.push('-vf', `scale=${size}:force_original_aspect_ratio=decrease`);
    args.push(outPath);
    await run('ffmpeg', args, input);
  }

  /** 1-second scale-safe frame suitable for posters/thumbnails. */
  async poster(input: string, outPath: string, at = 0): Promise<void> {
    await this.extractFrame(input, outPath, at, '640:-2');
  }

  /** First frame (at 0) and last frame (duration - 0.05). */
  async firstLastFrames(input: string, firstPath: string, lastPath: string, durationSeconds: number): Promise<void> {
    await Promise.all([
      this.extractFrame(input, firstPath, 0, '1280:-2'),
      this.extractFrame(input, lastPath, Math.max(0, durationSeconds - 0.05), '1280:-2'),
    ]);
  }

  /** Create a deterministic black-border storyboard layout reference. */
  async storyboardGridTemplate(outPath: string, panelCount: 3 | 6 | 9): Promise<void> {
    const columns = 3;
    const rows = panelCount / columns;
    const cell = 512;
    await mkdir(dirname(outPath), { recursive: true });
    await run('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', `color=c=white:s=${columns * cell}x${rows * cell}`,
      '-vf', `drawgrid=w=${cell}:h=${cell}:t=8:c=black`,
      '-frames:v', '1', '-update', '1', outPath,
    ], outPath);
  }

  /** One black-framed panel used when regenerating only one grid cell. */
  async storyboardPanelTemplate(outPath: string): Promise<void> {
    await mkdir(dirname(outPath), { recursive: true });
    await run('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=white:s=1536x1024',
      '-vf', 'drawbox=x=0:y=0:w=iw:h=ih:t=10:c=black',
      '-frames:v', '1', '-update', '1', outPath,
    ], outPath);
  }

  /** Split an AI-generated grid by fixed geometry; no image AI involved. */
  async splitStoryboardGrid(input: string, outputPaths: string[], panelCount: 3 | 6 | 9): Promise<void> {
    if (outputPaths.length !== panelCount) throw new Error('storyboard output count does not match panel count');
    const info = await this.probe(input);
    if (!info.width || !info.height) throw new Error('cannot read storyboard image dimensions');
    const columns = 3;
    const rows = panelCount / columns;
    const cellWidth = Math.floor(info.width / columns);
    const cellHeight = Math.floor(info.height / rows);
    const inset = Math.max(2, Math.round(Math.min(cellWidth, cellHeight) * 0.004));
    await Promise.all(outputPaths.map(async (outPath, index) => {
      const column = index % columns;
      const row = Math.floor(index / columns);
      const x = column * cellWidth + inset;
      const y = row * cellHeight + inset;
      const width = Math.max(2, cellWidth - inset * 2);
      const height = Math.max(2, cellHeight - inset * 2);
      await mkdir(dirname(outPath), { recursive: true });
      await run('ffmpeg', [
        '-y', '-i', input, '-vf', `crop=${width}:${height}:${x}:${y}`,
        '-frames:v', '1', '-update', '1', outPath,
      ], input);
    }));
  }

  /** Rebuild a black-border sheet from selected panel versions locally. */
  async composeStoryboardGrid(inputs: string[], outPath: string, panelCount: 3 | 6 | 9): Promise<void> {
    if (inputs.length !== panelCount) throw new Error('storyboard input count does not match panel count');
    const cell = 512;
    const columns = 3;
    const rows = panelCount / columns;
    const inputArgs = inputs.flatMap((path) => ['-i', path]);
    const filters = inputs.map((_, index) =>
      `[${index}:v]scale=${cell - 12}:${cell - 12}:force_original_aspect_ratio=decrease,pad=${cell}:${cell}:(ow-iw)/2:(oh-ih)/2:color=black[p${index}]`,
    );
    const layout = inputs.map((_, index) => `${(index % columns) * cell}_${Math.floor(index / columns) * cell}`).join('|');
    filters.push(`${inputs.map((_, index) => `[p${index}]`).join('')}xstack=inputs=${panelCount}:layout=${layout}:fill=black,drawgrid=w=${cell}:h=${cell}:t=8:c=black[out]`);
    await mkdir(dirname(outPath), { recursive: true });
    await run('ffmpeg', [
      '-y', ...inputArgs, '-filter_complex', filters.join(';'), '-map', '[out]',
      '-frames:v', '1', '-update', '1', outPath,
    ], outPath);
  }

  /** Detect obvious edit points using FFmpeg's deterministic scene score. */
  async detectSceneCuts(input: string, threshold = 0.35): Promise<number[]> {
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold >= 1) throw new Error('scene threshold must be between 0 and 1');
    const { stderr } = await runResult('ffmpeg', [
      '-hide_banner', '-nostats', '-i', input,
      '-filter:v', `select='gt(scene,${threshold})',showinfo`,
      '-an', '-f', 'null', '-',
    ], input);
    return parseSceneCutTimestamps(stderr);
  }

  /** Extract a compact, evenly sampled WebP strip in one FFmpeg process. */
  /** One still frame with optional color filters, for local look previews. */
  async previewFrame(input: string, outPath: string, timeSeconds: number, videoFilters: string[] = []): Promise<void> {
    await mkdir(dirname(outPath), { recursive: true });
    const filters = videoFilters.map((filter) => filter.trim()).filter(Boolean);
    await run('ffmpeg', [
      '-y', '-hide_banner', '-v', 'error', '-nostdin',
      '-ss', String(Math.max(0, timeSeconds)),
      '-i', input,
      '-frames:v', '1',
      ...(filters.length ? ['-vf', filters.join(',')] : []),
      '-q:v', '3',
      outPath,
    ], input);
  }

  async filmstrip(input: string, outDir: string, durationSeconds: number, frameCount = 12): Promise<Array<{ path: string; timeSeconds: number }>> {
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error('filmstrip duration must be positive');
    const count = Math.min(24, Math.max(2, Math.round(frameCount)));
    await mkdir(outDir, { recursive: true });
    const fps = count / Math.max(0.1, durationSeconds);
    // Homebrew FFmpeg may omit libwebp. Prefer WebP, fall back to JPEG; the
    // callers only store the returned relative path.
    let files: string[] = [];
    try {
      await run('ffmpeg', [
        '-y', '-hide_banner', '-nostats', '-i', input,
        '-vf', `fps=${fps.toFixed(6)},scale=240:-2:force_original_aspect_ratio=decrease`,
        '-frames:v', String(count), '-c:v', 'libwebp', '-q:v', '70',
        join(outDir, 'frame-%04d.webp'),
      ], input);
      files = (await readdir(outDir)).filter((name) => /^frame-\d+\.webp$/i.test(name)).sort();
    } catch {
      await run('ffmpeg', [
        '-y', '-hide_banner', '-nostats', '-i', input,
        '-vf', `fps=${fps.toFixed(6)},scale=240:-2:force_original_aspect_ratio=decrease`,
        '-frames:v', String(count), '-c:v', 'mjpeg', '-q:v', '3',
        join(outDir, 'frame-%04d.jpg'),
      ], input);
      files = (await readdir(outDir)).filter((name) => /^frame-\d+\.jpg$/i.test(name)).sort();
    }
    return files.map((name, index) => ({
      path: join(outDir, name),
      timeSeconds: Number(Math.min(Math.max(0, durationSeconds - 0.05), index * durationSeconds / count).toFixed(3)),
    }));
  }

  /** Decode every video/audio packet; metadata alone cannot establish decodability. */
  async verifyDecode(input: string): Promise<void> {
    await run('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', '-xerror', '-i', input,
      '-map', '0:v:0', '-map', '0:a?', '-f', 'null', '-'], input);
  }

  /** Eight evenly sampled pictures, letterboxed so the whole source frame remains visible. */
  async contactSheet(input: string, outPath: string, durationSeconds: number): Promise<void> {
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error('contact sheet duration must be positive');
    await mkdir(dirname(outPath), { recursive: true });
    await run('ffmpeg', ['-y', '-hide_banner', '-v', 'error', '-nostdin', '-i', input,
      '-vf', `fps=${(8 / durationSeconds).toFixed(8)},scale=480:270:force_original_aspect_ratio=decrease,pad=480:270:(ow-iw)/2:(oh-ih)/2,tile=4x2`,
      '-frames:v', '1', outPath], input);
  }

  /** Trim input to [start, end] into outPath (mp4, h264+aac). */
  async trim(
    input: string,
    outPath: string,
    start: number,
    end: number,
    options?: { proxy?: boolean; audio?: { volume?: number; mute?: boolean; normalize?: boolean }; ensureAudio?: boolean; videoFilters?: string[]; variableFrameRate?: boolean },
  ): Promise<void> {
    await mkdir(dirname(outPath), { recursive: true });
    const audio = options?.audio;
    const clipDuration = Math.max(0.1, end - start);
    const args = ['-y', '-ss', String(start), '-i', input];
    const keepSourceAudio = !audio?.mute;
    // P0 fix: anullsrc is a FILL-IN for silent sources, never a replacement.
    // Mapping it unconditionally (-map 1:a) discarded the source audio on
    // every timeline export. Only inject when a track must exist but the
    // source has none.
    let sourceHasAudio = false;
    if (keepSourceAudio || options?.ensureAudio) {
      try {
        sourceHasAudio = (await this.probe(input)).hasAudio;
      } catch {
        sourceHasAudio = false;
      }
      if (!keepSourceAudio || !sourceHasAudio) {
        // Guarantee a mono/stereo audio track for later amix/xfade (P1): a clip
        // without any audio stream would otherwise break the export graph.
        args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
      }
    }
    args.push('-t', String(clipDuration));
    const audioFilters: string[] = [];
    if (keepSourceAudio && sourceHasAudio && audio?.normalize !== false) {
      const measured = await this.measureLoudness(input, start, clipDuration);
      if (measured) {
        audioFilters.push(
          `loudnorm=I=-16:LRA=11:TP=-1.5:measured_I=${measured.integratedLufs}:measured_LRA=${measured.rangeLu}:measured_TP=${measured.truePeakDb}:measured_thresh=${measured.thresholdDb}:offset=${measured.targetOffset}:linear=true:print_format=summary`,
        );
      }
    }
    if (keepSourceAudio && audio?.volume !== undefined && audio.volume !== 1) {
      audioFilters.push(`volume=${Number(audio.volume).toFixed(3)}`);
    }
    if (audioFilters.length) {
      args.push('-af', audioFilters.join(','));
    }
    const videoFilters = (options?.videoFilters ?? []).map((filter) => filter.trim()).filter(Boolean);
    if (videoFilters.length) args.push('-vf', videoFilters.join(','));
    args.push('-c:v', 'libx264', '-preset', options?.proxy ? 'veryfast' : 'fast', '-crf', options?.proxy ? '23' : '18');
    if (options?.variableFrameRate) args.push(...fpsModeArgs());
    if (keepSourceAudio && sourceHasAudio) {
      // Keep the ORIGINAL audio: default stream selection picks 0:a.
      args.push('-c:a', 'aac');
    } else if (options?.ensureAudio) {
      // A muted clip still needs a silent stream because concat/acrossfade
      // require every timeline segment to expose audio.
      args.push('-map', '0:v', '-map', '1:a', '-c:a', 'aac');
    } else {
      args.push('-an');
    }
    args.push('-shortest', '-movflags', '+faststart', outPath);
    await run('ffmpeg', args, input);
  }

  /**
   * Concat clips (each already trimmed, same codec/params) with optional
   * crossfade between segments. `xfade` requires matching resolutions.
   */
  async concat(
    clips: string[],
    outPath: string,
    options?: { transitions?: Array<{ type: 'cut' | 'fade' | 'dissolve' | 'none'; duration: number }>; variableFrameRate?: boolean },
  ): Promise<void> {
    await mkdir(dirname(outPath), { recursive: true });
    if (clips.length === 0) throw new Error('concat: no clips');
    if (clips.length === 1) {
      await run('ffmpeg', ['-y', '-i', clips[0]!, '-c', 'copy', outPath], outPath);
      return;
    }
    const firstInfo = await this.probe(clips[0]!);
    const targetWidth = Math.max(2, Math.floor((firstInfo.width ?? 1920) / 2) * 2);
    const targetHeight = Math.max(2, Math.floor((firstInfo.height ?? 1080) / 2) * 2);
    const transitions = clips.slice(1).map((_, i) => options?.transitions?.[i] ?? { type: 'cut' as const, duration: 0 });
    const hasTransition = transitions.some((transition) => transition.duration > 0 && transition.type !== 'cut' && transition.type !== 'none');
    if (!hasTransition) {
      // Normalize both streams before concatenation. Codec-copy concatenation
      // silently loses or corrupts audio when clips differ in resolution,
      // sample rate, channel layout, or time base.
      const inputs: string[] = [];
      let filter = '';
      clips.forEach((c, i) => {
        inputs.push('-i', c);
        filter += `[${i}:v]scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2,setsar=1,settb=AVTB,setpts=PTS-STARTPTS[v${i}];`;
        filter += `[${i}:a]aresample=44100,asetpts=PTS-STARTPTS[a${i}];`;
      });
      filter += clips.map((_, i) => `[v${i}][a${i}]`).join('') + `concat=n=${clips.length}:v=1:a=1[vout][aout]`;
      await run(
        'ffmpeg',
        ['-y', ...inputs, '-filter_complex', filter, '-map', '[vout]', '-map', '[aout]', '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-c:a', 'aac', ...(options?.variableFrameRate ? fpsModeArgs() : []), '-movflags', '+faststart', outPath],
        outPath,
      );
      return;
    }
    // Mixed transition chain: scale video and normalize audio timestamps first,
    // then use concat for cuts and xfade/acrossfade for visual transitions.
    let filter = '';
    const inputs: string[] = [];
    clips.forEach((c, i) => {
      inputs.push('-i', c);
      // concat emits AVTB (1/1,000,000), while a raw input commonly keeps its
      // container time base (for example 1/12,288). A later xfade requires
      // both inputs to match, so normalize every branch before chaining cuts
      // and transitions.
      filter += `[${i}:v]scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2,setsar=1,settb=AVTB,setpts=PTS-STARTPTS[v${i}];`;
      filter += `[${i}:a]aresample=44100,asetpts=PTS-STARTPTS[a${i}];`;
    });
    let prevV = 'v0';
    let prevA = 'a0';
    const durations: number[] = [];
    for (const c of clips) {
      const info = await this.probe(c);
      durations.push(info.durationSeconds ?? 5);
    }
    let accumulated = durations[0] ?? 0;
    for (let i = 1; i < clips.length; i++) {
      const transition = transitions[i - 1]!;
      const d = Math.min(Math.max(0, transition.duration), accumulated / 2, (durations[i] ?? 0) / 2);
      const nextV = `vx${i}`;
      const nextA = `ax${i}`;
      if (d > 0 && transition.type !== 'cut' && transition.type !== 'none') {
        const effect = transition.type === 'fade' ? 'fadeblack' : 'fade';
        const offset = Math.max(0, accumulated - d);
        filter += `[${prevV}][v${i}]xfade=transition=${effect}:duration=${d}:offset=${offset}[${nextV}];`;
        if (transition.type === 'fade') {
          // Dip-to-black also dips the audio: fade the outgoing track to
          // silence over the first half of the overlap, then fade the incoming
          // track in over the second half. A plain crossfade would keep both
          // voices audible through a black frame.
          const half = d / 2;
          filter += `[${prevA}]afade=t=out:st=${offset}:d=${half}[${nextA}out];`;
          filter += `[a${i}]adelay=${Math.round(offset * 1000)}:all=1,afade=t=in:st=${half}:d=${half}[${nextA}in];`;
          filter += `[${nextA}out][${nextA}in]amix=inputs=2:duration=longest:normalize=0[${nextA}];`;
        } else {
          filter += `[${prevA}][a${i}]acrossfade=d=${d}:c1=tri:c2=tri[${nextA}];`;
        }
        accumulated += (durations[i] ?? 0) - d;
      } else {
        filter += `[${prevV}][v${i}]concat=n=2:v=1:a=0[${nextV}];`;
        filter += `[${prevA}][a${i}]concat=n=2:v=0:a=1[${nextA}];`;
        accumulated += durations[i] ?? 0;
      }
      prevV = nextV;
      prevA = nextA;
    }
    await run(
      'ffmpeg',
      ['-y', ...inputs, '-filter_complex', filter.replace(/;+$/, ''), '-map', `[${prevV}]`, '-map', `[${prevA}]`, '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-c:a', 'aac', ...(options?.variableFrameRate ? fpsModeArgs() : []), '-movflags', '+faststart', outPath],
      outPath,
    );
  }

  /** Replace the final video's audio with a project master track. Video is
   * stream-copied; the master is padded/truncated to the final film length. */
  async replaceAudio(videoPath: string, audioPath: string, outPath: string, durationSeconds: number, audioStart = 0): Promise<void> {
    await mkdir(dirname(outPath), { recursive: true });
    await run('ffmpeg', [
      '-y', '-hide_banner', '-v', 'error', '-nostdin',
      '-i', videoPath,
      '-ss', String(Math.max(0, audioStart)),
      '-i', audioPath,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'copy',
      '-af', 'apad',
      '-c:a', 'aac',
      '-t', String(Math.max(0.1, durationSeconds)),
      '-movflags', '+faststart',
      outPath,
    ], videoPath);
  }

  /** Mix one project-level BGM into the finished timeline. Ducking is driven
   * by the actual dialogue/master track, not rebuilt inside each Shot. */
  async mixProjectBgm(
    videoPath: string,
    bgmPath: string,
    outPath: string,
    durationSeconds: number,
    options: { bgmGainDb: number; duckingEnabled: boolean; duckingGainDb: number },
    offset = 0,
  ): Promise<void> {
    await mkdir(dirname(outPath), { recursive: true });
    const bgmGain = Math.pow(10, options.bgmGainDb / 20).toFixed(6);
    const duckRatio = Math.max(1, Math.min(20, Math.pow(10, Math.abs(options.duckingGainDb) / 20))).toFixed(3);
    const music = offset > 0 ? `[1:a]atrim=start=${offset},asetpts=PTS-STARTPTS,` : '[1:a]';
    const filter = options.duckingEnabled
      ? `[0:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asplit=2[voice][side];${music}aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=${bgmGain}[music];[music][side]sidechaincompress=threshold=0.02:ratio=${duckRatio}:attack=20:release=300[ducked];[voice][ducked]amix=inputs=2:duration=first:normalize=0[a]`
      : `[0:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[voice];${music}aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=${bgmGain}[music];[voice][music]amix=inputs=2:duration=first:normalize=0[a]`;
    await run('ffmpeg', [
      '-y', '-hide_banner', '-v', 'error', '-nostdin',
      '-i', videoPath,
      '-stream_loop', '-1', '-i', bgmPath,
      '-filter_complex', filter,
      '-map', '0:v:0', '-map', '[a]',
      '-c:v', 'copy', '-c:a', 'aac', '-t', String(Math.max(0.1, durationSeconds)),
      '-movflags', '+faststart', outPath,
    ], videoPath);
  }

  /**
   * Synthetic render (mock provider): testsrc clip with optional burned-in
   * label. Lets the whole Take pipeline run offline.
   */
  async syntheticVideo(outPath: string, durationSeconds: number, label: string, size = '1280x720'): Promise<void> {
    await mkdir(dirname(outPath), { recursive: true });
    // drawtext is filter-graph hostile: keep only safe chars and escape rest.
    const safe = label
      .replace(/[^\x20-\x7E]/g, ' ')
      .replace(/[\\':,%]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    const drawtext = safe
      ? `,drawtext=text='${safe}':x=(w-text_w)/2:y=(h-text_h)/2:fontsize=48:fontcolor=white:box=1:boxcolor=black@0.5:boxborderw=16`
      : '';
    // Both sources are finite. An AAC packet boundary with -shortest can
    // discard the final video frame (e.g. a 109-frame performance shot).
    const frames = Math.ceil(durationSeconds * 24 - 1e-6);
    const args = (filter: string) => [
      '-y',
      '-f', 'lavfi',
      '-i', `testsrc2=duration=${Math.floor(frames * 1e6 / 24)}us:size=${size}:rate=24`,
      '-f', 'lavfi',
      '-i', 'sine=frequency=440:duration=' + durationSeconds,
      '-vf', filter,
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '20',
      '-c:a', 'aac', '-movie_timescale', '24000',
      '-movflags', '+faststart',
      outPath,
    ];
    try {
      await run('ffmpeg', args(`format=yuv420p${drawtext}`), outPath);
    } catch (error) {
      // Some Homebrew FFmpeg builds have drawtext but no usable default font.
      // The label is diagnostic only; retry the same clip without it.
      if (!drawtext) throw error;
      await run('ffmpeg', args('format=yuv420p'), outPath);
    }
  }
}

export async function pathReadable(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}
