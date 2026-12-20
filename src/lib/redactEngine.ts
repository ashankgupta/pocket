import { heicToJpeg } from './heicEngine';

export type RedactMode = 'black' | 'blur';
export type RedactFormat = 'png' | 'jpeg' | 'pdf';
export type BrushSize = 'small' | 'medium' | 'large';
export type RedactTool = 'brush' | 'shape';

/** Brush radius as a fraction of the image width, so it scales with the preview. */
export const BRUSH_RADII: Record<BrushSize, number> = {
  small: 0.016,
  medium: 0.032,
  large: 0.065,
};

export interface RedactPoint {
  x: number;
  y: number;
}

export interface RedactRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A freehand round stroke, or a rectangle dragged between two corners. */
export type RedactStroke =
  | { kind: 'brush'; points: RedactPoint[]; radius: number; mode: RedactMode }
  | { kind: 'shape'; rect: RedactRect; mode: RedactMode };

export interface PreparedSource {
  image: Blob;
  width: number;
  height: number;
  isPdf: boolean;
  pageCount: number;
  pageIndex: number;
  pdfBytes?: Uint8Array;
}

type PaintRequest = {
  id: number;
  source: Blob;
  strokes: RedactStroke[];
  format: 'png' | 'jpeg';
};
type PaintMessage =
  | { id: number; blob: Blob }
  | { id: number; error: string };

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, { resolve: (blob: Blob) => void; reject: (error: Error) => void }>();

function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('../workers/redact.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (event: MessageEvent<PaintMessage>) => {
    const message = event.data;
    const job = pending.get(message.id);
    if (!job) return;
    pending.delete(message.id);
    if ('blob' in message) job.resolve(message.blob);
    else job.reject(new Error(message.error));
  };
  worker.onerror = () => {
    for (const job of pending.values()) job.reject(new Error('The image worker crashed. Please try again.'));
    pending.clear();
  };
  return worker;
}

/** Paint the strokes into a fresh canvas in a worker, so the UI never freezes. */
export function paintRedacted(
  source: Blob,
  strokes: RedactStroke[],
  format: 'png' | 'jpeg',
): Promise<Blob> {
  const id = nextId;
  nextId += 1;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    const request: PaintRequest = { id, source, strokes, format };
    getWorker().postMessage(request);
  });
}

function canvasBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('This browser could not render the page.'));
    }, 'image/png');
  });
}

/** Turn a screenshot or one PDF page into an image we can mark up. */
export async function prepareRedactSource(file: File, pageIndex = 0): Promise<PreparedSource> {
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);

  if (!isPdf) {
    let source: Blob = file;
    let width = 0;
    let height = 0;
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      width = bitmap.width;
      height = bitmap.height;
      bitmap.close();
    } catch {
      source = await heicToJpeg(file, 0.95);
      const bitmap = await createImageBitmap(source);
      width = bitmap.width;
      height = bitmap.height;
      bitmap.close();
    }
    return { image: source, width, height, isPdf: false, pageCount: 0, pageIndex: 0 };
  }

  // PDF rendering is a big engine — only fetch it when someone opens a PDF here.
  const [pdfjs, workerUrl] = await Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl.default;

  const pdfBytes = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjs.getDocument({ data: pdfBytes.slice(), useSystemFonts: true }).promise;
  try {
    if (pageIndex < 0 || pageIndex >= pdf.numPages) throw new Error('That page is not in this PDF.');
    const page = await pdf.getPage(pageIndex + 1);
    const viewport = page.getViewport({ scale: 1.5 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('This browser cannot display PDF pages.');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    return {
      image: await canvasBlob(canvas),
      width: canvas.width,
      height: canvas.height,
      isPdf: true,
      pageCount: pdf.numPages,
      pageIndex,
      pdfBytes,
    };
  } finally {
    await pdf.destroy();
  }
}
