export interface FastVideoResult {
  blob: Blob;
  width: number;
  height: number;
  attempts: number;
}

type Request = { id: number; file: Blob; targetBytes: number };
type WorkerMessage =
  | { id: number; type: 'progress'; progress: number }
  | { id: number; type: 'result'; bytes: Uint8Array; width: number; height: number; attempts: number }
  | { id: number; type: 'error'; message: string };

type Pending = {
  resolve: (result: FastVideoResult) => void;
  reject: (error: Error) => void;
  onProgress?: (fraction: number) => void;
};

const STALL_MS = 20_000;

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function getWorker(): Worker {
  if (worker) return worker;

  worker = new Worker(new URL('../workers/fastVideo.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
    const message = event.data;
    const job = pending.get(message.id);
    if (!job) return;

    if (message.type === 'progress') {
      job.onProgress?.(message.progress);
      return;
    }
    pending.delete(message.id);
    if (message.type === 'result') {
      job.resolve({
        blob: new Blob([message.bytes as BlobPart], { type: 'video/mp4' }),
        width: message.width,
        height: message.height,
        attempts: message.attempts,
      });
    } else {
      job.reject(new Error(message.message));
    }
  };
  worker.onerror = () => {
    for (const [id, job] of pending) {
      job.reject(new Error('The fast video worker could not start.'));
      pending.delete(id);
    }
  };
  return worker;
}

/** Kill a stalled or cancelled fast encode so the next job starts clean. */
export function cancelFastVideo(): void {
  worker?.terminate();
  worker = null;
  for (const [id, job] of pending) {
    pending.delete(id);
    job.reject(new DOMException('Stopped', 'AbortError'));
  }
}

/**
 * Hardware-accelerated WebCodecs encode via mediabunny, in a worker.
 * If the worker stops reporting progress, kill it and let the caller fall back.
 */
export function fitVideoFast(
  file: Blob,
  targetBytes: number,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<FastVideoResult> {
  const id = nextId;
  nextId += 1;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Stopped', 'AbortError'));
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        pending.delete(id);
        worker?.terminate();
        worker = null;
        reject(new Error('Fast mode stopped responding.'));
      }, STALL_MS);
    };
    const clear = () => clearTimeout(timer);

    pending.set(id, {
      resolve: (result) => {
        clear();
        resolve(result);
      },
      reject: (error) => {
        clear();
        reject(error);
      },
      onProgress: (fraction) => {
        arm();
        onProgress?.(fraction);
      },
    });

    arm();
    const request: Request = { id, file, targetBytes };
    getWorker().postMessage(request);
  });
}
