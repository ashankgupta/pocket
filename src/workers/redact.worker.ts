/// <reference lib="webworker" />

import type { RedactStroke } from '../lib/redactEngine';

export {};

type Request = {
  id: number;
  source: Blob;
  strokes: RedactStroke[];
  format: 'png' | 'jpeg';
};

type Ctx = OffscreenCanvasRenderingContext2D;
type Bounds = { minX: number; minY: number; maxX: number; maxY: number };

/** Build a round-capped brush path or a rectangle. Returns true for a filled shape. */
function trace(ctx: Ctx, stroke: RedactStroke, w: number, h: number, ox = 0, oy = 0): boolean {
  ctx.beginPath();
  if (stroke.kind === 'shape') {
    const { x, y, w: rw, h: rh } = stroke.rect;
    ctx.rect(x * w - ox, y * h - oy, rw * w, rh * h);
    return true;
  }

  const points = stroke.points;
  if (points.length === 0) return false;
  if (points.length === 1) {
    ctx.arc(points[0].x * w - ox, points[0].y * h - oy, stroke.radius * w, 0, Math.PI * 2);
    return true;
  }
  ctx.moveTo(points[0].x * w - ox, points[0].y * h - oy);
  for (let i = 1; i < points.length; i += 1) {
    ctx.lineTo(points[i].x * w - ox, points[i].y * h - oy);
  }
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = stroke.radius * w * 2;
  return false;
}

function strokeBounds(stroke: RedactStroke, w: number, h: number): Bounds {
  if (stroke.kind === 'shape') {
    const { x, y, w: rw, h: rh } = stroke.rect;
    return { minX: x * w, minY: y * h, maxX: (x + rw) * w, maxY: (y + rh) * h };
  }
  const bounds: Bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const point of stroke.points) {
    bounds.minX = Math.min(bounds.minX, point.x * w);
    bounds.minY = Math.min(bounds.minY, point.y * h);
    bounds.maxX = Math.max(bounds.maxX, point.x * w);
    bounds.maxY = Math.max(bounds.maxY, point.y * h);
  }
  return bounds;
}

function paintBlur(ctx: Ctx, bitmap: ImageBitmap, stroke: RedactStroke, w: number, h: number): void {
  const brushRadius = stroke.kind === 'brush' ? stroke.radius * w : 0;
  const { minX, minY, maxX, maxY } = strokeBounds(stroke, w, h);
  const blurPx = brushRadius > 0
    ? Math.max(4, Math.round(brushRadius * 0.7))
    : Math.max(6, Math.round(Math.min(maxX - minX, maxY - minY) * 0.12));
  const pad = Math.ceil(Math.max(6, brushRadius * 1.5, blurPx * 2));

  const x = Math.max(0, Math.floor(minX - brushRadius - pad));
  const y = Math.max(0, Math.floor(minY - brushRadius - pad));
  const pw = Math.min(w, Math.ceil(maxX + brushRadius + pad)) - x;
  const ph = Math.min(h, Math.ceil(maxY + brushRadius + pad)) - y;
  if (pw < 2 || ph < 2) return;

  // White mask in the stroke's exact shape: blur must not darken anything outside it.
  const mask = new OffscreenCanvas(pw, ph);
  const maskCtx = mask.getContext('2d');
  if (!maskCtx) throw new Error('This browser cannot blur a stroke.');
  maskCtx.fillStyle = '#fff';
  maskCtx.strokeStyle = '#fff';
  if (trace(maskCtx, stroke, w, h, x, y)) maskCtx.fill();
  else maskCtx.stroke();

  // This canvas needs real transparency for destination-in to work.
  const blurred = new OffscreenCanvas(pw, ph);
  const blurCtx = blurred.getContext('2d');
  if (!blurCtx) throw new Error('This browser cannot blur a stroke.');
  blurCtx.fillStyle = '#fff';
  blurCtx.fillRect(0, 0, pw, ph);
  blurCtx.filter = `blur(${blurPx}px)`;
  blurCtx.drawImage(bitmap, x, y, pw, ph, 0, 0, pw, ph);
  blurCtx.filter = 'none';
  blurCtx.globalCompositeOperation = 'destination-in';
  blurCtx.drawImage(mask, 0, 0);
  ctx.drawImage(blurred, x, y);
}

self.onmessage = async (event: MessageEvent<Request>) => {
  const { id, source, strokes, format } = event.data;
  try {
    const bitmap = await createImageBitmap(source, { imageOrientation: 'from-image' });
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('This browser cannot redact images.');
    ctx.drawImage(bitmap, 0, 0);

    for (const stroke of strokes) {
      if (stroke.kind === 'brush' && stroke.points.length === 0) continue;
      if (stroke.mode === 'blur') {
        paintBlur(ctx, bitmap, stroke, bitmap.width, bitmap.height);
      } else {
        // Opaque pixels replace the originals: nothing recoverable is left behind.
        ctx.fillStyle = '#000';
        ctx.strokeStyle = '#000';
        if (trace(ctx, stroke, bitmap.width, bitmap.height)) ctx.fill();
        else ctx.stroke();
      }
    }
    bitmap.close();

    const blob = await canvas.convertToBlob({
      type: format === 'png' ? 'image/png' : 'image/jpeg',
      ...(format === 'jpeg' ? { quality: 0.95 } : {}),
    });
    self.postMessage({ id, blob });
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
};
