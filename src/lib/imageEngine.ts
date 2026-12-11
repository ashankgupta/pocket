import type { FitOptions as CoreOptions, FitResult as CoreResult, ImageFormat } from './imageCore';

export type { ImageFormat } from './imageCore';

export interface FitOptions extends CoreOptions {
  onProgress?: (message: string) => void;
}

export interface FitResult {
  blob: Blob;
  width: number;
  height: number;
  quality: number;
  attempts: number;
  metadataRemoved: boolean;
  format: ImageFormat;
}

const MIME: Record<ImageFormat, string> = {
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  png: 'image/png',
};

type Request = { id: number; file: Blob; options: CoreOptions };
type WorkerMessage =
  | { id: number; type: 'progress'; message: string }
  | { id: number; type: 'result'; result: CoreResult }
  | { id: number; type: 'error'; message: string };

type Pending = {
  resolve: (result: FitResult) => void;
  reject: (error: Error) => void;
  onProgress?: (message: string) => void;
};

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function getWorker(): Worker {
  if (worker) return worker;

  worker = new Worker(new URL('../workers/image.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
    const message = event.data;
    const job = pending.get(message.id);
    if (!job) return;

    if (message.type === 'progress') {
      job.onProgress?.(message.message);
      return;
    }
    pending.delete(message.id);
    if (message.type === 'result') {
      job.resolve({
        blob: new Blob([message.result.bytes as BlobPart], { type: MIME[message.result.format] }),
        width: message.result.width,
        height: message.result.height,
        quality: message.result.quality,
        attempts: message.result.attempts,
        metadataRemoved: message.result.metadataRemoved,
        format: message.result.format,
      });
    } else {
      job.reject(new Error(message.message));
    }
  };
  worker.onerror = () => {
    for (const [id, job] of pending) {
      job.reject(new Error('The image worker crashed. Please try again.'));
      pending.delete(id);
    }
  };
  return worker;
}

/** Stop any resize in progress. A fresh worker is created on the next job. */
export function cancelFitJobs(): void {
  worker?.terminate();
  worker = null;
  for (const [id, job] of pending) {
    pending.delete(id);
    job.reject(new DOMException('Stopped', 'AbortError'));
  }
}

/** All Wasm resizing/encoding happens in a worker — the page stays responsive. */
export function fitPhoto(file: Blob, options: FitOptions): Promise<FitResult> {
  const id = nextId;
  nextId += 1;

  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress: options.onProgress });
    const request: Request = {
      id,
      file,
      options: {
        targetBytes: options.targetBytes,
        width: options.width,
        height: options.height,
        format: options.format ?? 'jpeg',
      },
    };
    getWorker().postMessage(request);
  });
}
