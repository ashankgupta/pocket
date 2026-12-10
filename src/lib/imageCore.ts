import { encode as encodeJpeg } from '@jsquash/jpeg';
import resize from '@jsquash/resize';
import { hasJpegMetadata } from './privacy';

export type ImageFormat = 'jpeg' | 'webp' | 'png';

const MIME: Record<ImageFormat, string> = {
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  png: 'image/png',
};

export interface FitOptions {
  targetBytes: number;
  width?: number;
  height?: number;
  format?: ImageFormat;
}

export interface FitResult {
  bytes: Uint8Array;
  width: number;
  height: number;
  quality: number;
  attempts: number;
  metadataRemoved: boolean;
  format: ImageFormat;
}

/** MozJPEG for JPG; the browser's own encoder for WebP and PNG. */
async function encodeAt(data: ImageData, quality: number, format: ImageFormat): Promise<Uint8Array> {
  if (format === 'jpeg') {
    const buffer = await encodeJpeg(data, { quality, optimize_coding: true, progressive: true });
    return new Uint8Array(buffer);
  }

  const canvas = new OffscreenCanvas(data.width, data.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This browser cannot encode images.');
  ctx.putImageData(data, 0, 0);
  const blob = await canvas.convertToBlob({
    type: MIME[format],
    ...(format === 'webp' ? { quality: quality / 100 } : {}),
  });
  if (blob.type !== MIME[format]) {
    throw new Error(`This browser cannot save ${format.toUpperCase()} images.`);
  }
  return new Uint8Array(await blob.arrayBuffer());
}

export async function imageDataToBlob(data: ImageData, quality = 92): Promise<Blob> {
  const buffer = await encodeJpeg(data, { quality, optimize_coding: true, progressive: true });
  return new Blob([buffer as BlobPart], { type: 'image/jpeg' });
}

/** Decode straight to the target size using the browser's native scaler. */
export async function bitmapToImageData(blob: Blob): Promise<ImageData> {
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('This browser cannot read image pixels.');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

async function decodeAtSize(blob: Blob, width: number, height: number): Promise<ImageData> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob, {
      imageOrientation: 'from-image',
      resizeWidth: width,
      resizeHeight: height,
      resizeQuality: 'high',
    });
  } catch {
    bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  }

  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('This browser cannot read image pixels.');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

const QUALITY_LADDER = [80, 68, 56, 44];

/**
 * Estimate the target size from the input file size, decode directly to it,
 * then try a few quality levels. No full-resolution Wasm encode or resize.
 */
export async function fitPhotoCore(
  file: Blob,
  options: FitOptions,
  onProgress: (message: string) => void,
): Promise<FitResult> {
  const budget = Math.floor(options.targetBytes * 0.97);
  onProgress('Reading the photo…');

  const probe = await createImageBitmap(file);
  const natW = probe.width;
  const natH = probe.height;
  probe.close();

  const format = options.format ?? 'jpeg';
  const exact = Boolean(options.width && options.height);

  // Only the JPEG fast path reads raw bytes. A small JPEG with Exif/XMP/IPTC
  // (location, camera serial, software) must be re-encoded, never passed through.
  let raw: Uint8Array | null = null;
  if (file.type === 'image/jpeg') raw = new Uint8Array(await file.arrayBuffer());
  const scrub = raw !== null && hasJpegMetadata(raw);

  if (format === 'jpeg' && raw !== null && file.size <= budget && !scrub) {
    if (!exact || (natW === options.width && natH === options.height)) {
      return {
        bytes: raw,
        width: natW,
        height: natH,
        quality: 100,
        attempts: 0,
        metadataRemoved: true,
        format,
      };
    }
  }

  let width = exact ? options.width! : natW;
  let height = exact ? options.height! : natH;

  if (!exact) {
    // JPEG/WebP bytes grow roughly with pixels, so sqrt gives a solid first guess.
    // PNG is closer to pixels × 3, so it starts from a smaller canvas.
    const scale = format === 'png'
      ? Math.min(0.95, Math.max(0.08, Math.sqrt(budget / Math.max(natW * natH * 3, 1)) * 1.25))
      : Math.min(0.95, Math.max(0.1, Math.sqrt(budget / Math.max(file.size, budget * 3)) * 0.9));
    width = Math.max(1, Math.round(natW * scale));
    height = Math.max(1, Math.round(natH * scale));
  }

  let image = await decodeAtSize(file, width, height);
  let attempts = 0;

  // PNG has no quality knob: pick a pixel size, then shrink it if the file is
  // still too big. This also keeps transparency intact.
  if (format === 'png') {
    let best: { bytes: Uint8Array; width: number; height: number } | null = null;
    for (let round = 0; round < 4; round += 1) {
      onProgress(`Encoding PNG at ${image.width}×${image.height} px…`);
      const bytes = await encodeAt(image, 100, 'png');
      attempts += 1;
      if (!best || bytes.byteLength < best.bytes.byteLength) {
        best = { bytes, width: image.width, height: image.height };
      }
      if (bytes.byteLength <= budget) break;
      image = await resize(image, {
        width: Math.max(1, Math.round(image.width * 0.75)),
        height: Math.max(1, Math.round(image.height * 0.75)),
        method: 'lanczos3',
      });
    }
    if (!best) throw new Error('This browser cannot encode a PNG this small.');
    return { ...best, quality: 100, attempts, metadataRemoved: true, format };
  }

  // Metadata-bearing JPEGs get one high-quality clean encode before the ladder.
  if (scrub) {
    onProgress('Removing hidden location data…');
    const clean = await encodeAt(image, 92, format);
    attempts += 1;
    if (clean.byteLength <= budget) {
      return {
        bytes: clean,
        width: image.width,
        height: image.height,
        quality: 92,
        attempts,
        metadataRemoved: true,
        format,
      };
    }
  }

  let bestQuality = -1;
  let best: { bytes: Uint8Array; quality: number; width: number; height: number } | null = null;

  for (let round = 0; round < 3; round += 1) {
    for (const quality of QUALITY_LADDER) {
      const bytes = await encodeAt(image, quality, format);
      attempts += 1;
      onProgress(`Trying ${image.width}×${image.height} px · quality ${quality}…`);
      if (bytes.byteLength <= budget && quality > bestQuality) {
        bestQuality = quality;
        best = { bytes, quality, width: image.width, height: image.height };
        break;
      }
    }
    if (best) break;

    image = await resize(image, {
      width: Math.max(1, Math.round(image.width * 0.75)),
      height: Math.max(1, Math.round(image.height * 0.75)),
      method: 'lanczos3',
    });
  }

  if (!best) {
    const tiny = await resize(image, {
      width: Math.max(1, Math.round(image.width * 0.4)),
      height: Math.max(1, Math.round(image.height * 0.4)),
      method: 'lanczos3',
    });
    const bytes = await encodeAt(tiny, 35, format);
    attempts += 1;
    best = { bytes, quality: 35, width: tiny.width, height: tiny.height };
  }

  return { ...best, attempts, metadataRemoved: true, format };
}
