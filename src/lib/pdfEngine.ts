export interface PdfPage {
  name: string;
  /** Image bytes, or the whole PDF when `pdfPage` is set. */
  blob: Blob;
  /** Zero-based page index inside `blob` when copying from an existing PDF. */
  pdfPage?: number;
  /** Extra clockwise rotation in degrees, applied when the PDF is assembled. */
  rotation?: number;
}

export interface PrintSheet {
  blob: Blob;
  mmWidth: number;
  mmHeight: number;
  columns: number;
  rows: number;
}

export interface PdfCompressOptions {
  blob: Blob;
  targetPerPage: number;
}

type Request = {
  id: number;
  pages?: PdfPage[];
  sheet?: PrintSheet;
  compress?: PdfCompressOptions;
  inspect?: Blob;
  replace?: { blob: Blob; pageIndex: number; image: Blob };
};
type WorkerMessage =
  | { id: number; type: 'progress'; message: string }
  | { id: number; type: 'result'; blob: Blob }
  | { id: number; type: 'count'; count: number }
  | { id: number; type: 'error'; message: string };

type Pending = {
  resolve: (value: Blob | number) => void;
  reject: (error: Error) => void;
  onProgress?: (message: string) => void;
};

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function getWorker(): Worker {
  if (worker) return worker;

  worker = new Worker(new URL('../workers/pdf.worker.ts', import.meta.url), { type: 'module' });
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
      job.resolve(message.blob);
    } else if (message.type === 'count') {
      job.resolve(message.count);
    } else {
      job.reject(new Error(message.message));
    }
  };
  worker.onerror = () => {
    for (const [id, job] of pending) {
      job.reject(new Error('The PDF worker crashed. Please try again.'));
      pending.delete(id);
    }
  };
  return worker;
}

/** PDF assembly runs in a worker so decoding lots of photos never blocks the UI. */
export function makePdf(pages: PdfPage[], onProgress?: (message: string) => void): Promise<Blob> {
  if (pages.length === 0) return Promise.reject(new Error('Add at least one page first.'));
  const id = nextId;
  nextId += 1;

  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: (value) => resolve(value as Blob), reject, onProgress });
    const request: Request = { id, pages };
    getWorker().postMessage(request);
  });
}

/** Lay out one photo at true physical size on an A4 print sheet. */
export function makePrintSheet(sheet: PrintSheet, onProgress?: (message: string) => void): Promise<Blob> {
  const id = nextId;
  nextId += 1;

  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: (value) => resolve(value as Blob), reject, onProgress });
    const request: Request = { id, sheet };
    getWorker().postMessage(request);
  });
}

/** Recompress the JPEG images inside an existing PDF. */
export function compressPdf(
  options: PdfCompressOptions,
  onProgress?: (message: string) => void,
): Promise<Blob> {
  const id = nextId;
  nextId += 1;

  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: (value) => resolve(value as Blob), reject, onProgress });
    const request: Request = { id, compress: options };
    getWorker().postMessage(request);
  });
}

/** Replace one PDF page with a flattened, already-redacted PNG. */
export function replacePdfPage(
  blob: Blob,
  pageIndex: number,
  image: Blob,
  onProgress?: (message: string) => void,
): Promise<Blob> {
  const id = nextId;
  nextId += 1;

  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: (value) => resolve(value as Blob), reject, onProgress });
    const request: Request = { id, replace: { blob, pageIndex, image } };
    getWorker().postMessage(request);
  });
}

/** Count the pages in an existing PDF without parsing it on the main thread. */
export function inspectPdfPages(blob: Blob): Promise<number> {
  const id = nextId;
  nextId += 1;

  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: (value) => resolve(value as number), reject });
    const request: Request = { id, inspect: blob };
    getWorker().postMessage(request);
  });
}
