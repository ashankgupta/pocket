import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile } from '@ffmpeg/util';
import { cancelFastVideo, fitVideoFast } from './fastVideoEngine';
import { hasMp4Metadata } from './privacy';
import { fileExtension } from './util';

export interface VideoFitOptions {
  targetBytes: number;
  onProgress?: (message: string, fraction?: number) => void;
  signal?: AbortSignal;
}

export function stopped(): DOMException {
  return new DOMException('Stopped', 'AbortError');
}

export interface VideoFitResult {
  blob: Blob;
  attempts: number;
  engine: 'fast' | 'wasm' | 'none';
  detail: string;
  metadataRemoved: boolean;
}

// Four rungs instead of five — fewer full re-encodes on a slow CPU.
const PLANS = [
  { scale: 1, crf: 26, audio: '96k' },
  { scale: 0.75, crf: 32, audio: '64k' },
  { scale: 0.5, crf: 38, audio: '48k' },
  { scale: 0.35, crf: 40, audio: '48k' },
];

let ffmpeg: FFmpeg | null = null;
let loading: Promise<FFmpeg> | null = null;
let progressListener: ((fraction: number) => void) | undefined;

async function getFfmpeg(onProgress?: (fraction: number) => void): Promise<FFmpeg> {
  // The core is loaded once; each job gets to hear its own progress.
  progressListener = onProgress;
  if (ffmpeg?.loaded) return ffmpeg;
  if (loading) return loading;

  ffmpeg = new FFmpeg();
  ffmpeg.on('progress', ({ progress }) => {
    progressListener?.(Math.min(1, Math.max(0, progress)));
  });

  const base = import.meta.env.BASE_URL;
  const coreURL = new URL(`${base}ffmpeg/ffmpeg-core.js`, document.baseURI).href;
  const wasmURL = new URL(`${base}ffmpeg/ffmpeg-core.wasm`, document.baseURI).href;

  loading = ffmpeg.load({ coreURL, wasmURL }).then(() => {
    if (!ffmpeg) throw new Error('ffmpeg failed to start.');
    return ffmpeg;
  });
  return loading;
}

/** FFmpeg.wasm fallback — works everywhere, but CPU-only and slower. */
async function fitVideoWasm(
  file: Blob,
  fileName: string,
  options: VideoFitOptions,
): Promise<VideoFitResult> {
  options.signal?.addEventListener('abort', () => {
    ffmpeg?.terminate();
    ffmpeg = null;
    loading = null;
  }, { once: true });

  const engine = await getFfmpeg((fraction) => {
    options.onProgress?.(`Encoding… ${Math.round(fraction * 100)}%`, fraction);
  });

  const ext = fileExtension(fileName) || 'mp4';
  const input = `input.${ext}`;
  const output = 'output.mp4';
  await engine.writeFile(input, await fetchFile(file));

  let lastBytes: Uint8Array | null = null;
  let used = PLANS[PLANS.length - 1];
  let attempts = 0;

  // Start at the rung the byte ratio suggests — usually one encode is enough.
  const ratio = options.targetBytes / Math.max(file.size, 1);
  let start = 0;
  if (ratio < 0.12) start = PLANS.length - 1;
  else if (ratio < 0.3) start = 2;
  else if (ratio < 0.6) start = 1;

  for (let i = start; i < PLANS.length; i += 1) {
    if (options.signal?.aborted) throw stopped();
    const plan = PLANS[i];
    options.onProgress?.(`Trying ${Math.round(plan.scale * 100)}% size, quality ${plan.crf}…`);
    try {
      await engine.deleteFile(output);
    } catch {
      // First run: nothing to delete.
    }

    const vf = `scale=trunc(iw*${plan.scale}/2)*2:trunc(ih*${plan.scale}/2)*2`;
    const code = await engine.exec([
      '-i', input,
      '-vf', vf,
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', String(plan.crf),
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', plan.audio,
      '-movflags', '+faststart',
      output,
    ]);
    if (options.signal?.aborted) throw stopped();
    if (code !== 0) continue;

    const data = await engine.readFile(output);
    if (typeof data === 'string') continue;
    lastBytes = data;
    used = plan;
    attempts += 1;
    options.onProgress?.(`Result: ${(data.byteLength / (1024 * 1024)).toFixed(1)} MB`);
    if (data.byteLength <= options.targetBytes) break;

    // Way over the limit? Skip the middle rungs and try the smallest sizes.
    if (data.byteLength > options.targetBytes * 3) i = PLANS.length - 2;
  }

  try {
    await engine.deleteFile(input);
  } catch {
    // Ignore.
  }

  if (!lastBytes) throw new Error('This video could not be read. Try an MP4 or MOV file.');

  return {
    blob: new Blob([lastBytes as BlobPart], { type: 'video/mp4' }),
    attempts,
    engine: 'wasm',
    detail: `${Math.round(used.scale * 100)}% size`,
    metadataRemoved: true,
  };
}

/** Terminating FFmpeg leaves its pending promise unresolved, so race it against Stop. */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(stopped());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export type AudioFormat = 'mp3' | 'm4a';

export interface AudioOptions {
  signal?: AbortSignal;
  onProgress?: (message: string, fraction?: number) => void;
}

/** Pull just the sound track out of a video, using the already-bundled Wasm core. */
export async function extractAudio(
  file: Blob,
  fileName: string,
  format: AudioFormat,
  options: AudioOptions = {},
): Promise<{ blob: Blob; detail: string }> {
  const abort = () => {
    ffmpeg?.terminate();
    ffmpeg = null;
    loading = null;
  };
  options.signal?.addEventListener('abort', abort, { once: true });

  try {
    if (options.signal?.aborted) throw stopped();
    const engine = await raceAbort(getFfmpeg((fraction) => {
      options.onProgress?.(`Extracting audio… ${Math.round(fraction * 100)}%`, fraction);
    }), options.signal);
    const ext = fileExtension(fileName) || 'mp4';
    const input = `audio-in.${ext}`;
    const output = `audio-out.${format}`;
    await raceAbort(engine.writeFile(input, await fetchFile(file)), options.signal);
    if (options.signal?.aborted) throw stopped();

    const args = [
      '-i', input,
      '-vn',
      '-map', '0:a:0?',
      '-c:a', format === 'mp3' ? 'libmp3lame' : 'aac',
      '-b:a', '160k',
      output,
    ];
    const code = await raceAbort(engine.exec(args), options.signal);
    if (options.signal?.aborted) throw stopped();
    if (code !== 0) throw new Error('This video has no audio track I can extract.');

    const data = await raceAbort(engine.readFile(output), options.signal);
    if (typeof data === 'string' || data.byteLength === 0) {
      throw new Error('No audio came out of that video.');
    }
    return {
      blob: new Blob([data as BlobPart], { type: format === 'mp3' ? 'audio/mpeg' : 'audio/mp4' }),
      detail: `Audio only · ${format.toUpperCase()}`,
    };
  } finally {
    options.signal?.removeEventListener('abort', abort);
    for (const name of [`audio-in.${fileExtension(fileName) || 'mp4'}`, `audio-out.${format}`]) {
      try {
        await ffmpeg?.deleteFile(name);
      } catch {
        // Nothing to clean up.
      }
    }
  }
}

/**
 * Try hardware-accelerated WebCodecs first; fall back to FFmpeg.wasm when the
 * browser or the file can't take the fast path.
 */
export async function fitVideo(file: Blob, fileName: string, options: VideoFitOptions): Promise<VideoFitResult> {
  options.signal?.addEventListener('abort', cancelFastVideo, { once: true });

  // Already a small MP4? Return it untouched — unless it carries location/user
  // data, in which case the clean re-encode below scrubs it.
  if (file.type === 'video/mp4' && file.size <= options.targetBytes) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!hasMp4Metadata(bytes)) {
      return {
        blob: file,
        attempts: 0,
        engine: 'none',
        detail: 'already under the limit',
        metadataRemoved: true,
      };
    }
    options.onProgress?.('Removing hidden location data from the video…', 0.02);
  }

  const forceWasm = new URLSearchParams(location.search).has('forceWasm');
  try {
    if (forceWasm) throw new Error('Wasm mode requested for testing.');
    options.onProgress?.('Fast mode: encoding with WebCodecs…', 0.02);
    const fast = await fitVideoFast(file, options.targetBytes, (fraction) => {
      options.onProgress?.(
        `Fast mode: encoding… ${Math.round(fraction * 100)}%`,
        fraction,
      );
    }, options.signal);
    if (options.signal?.aborted) throw stopped();
    return {
      blob: fast.blob,
      attempts: fast.attempts,
      engine: 'fast',
      detail: `${fast.width}×${fast.height}`,
      metadataRemoved: true,
    };
  } catch (error) {
    if (options.signal?.aborted) throw stopped();
    console.warn('[pocket] Fast video mode unavailable:', error instanceof Error ? error.message : error);
    options.onProgress?.('Fast mode unavailable — using the Wasm engine…', undefined);
    return fitVideoWasm(file, fileName, options);
  }
}
