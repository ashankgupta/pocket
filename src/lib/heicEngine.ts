/**
 * heic-to/next runs libheif (WebAssembly) in its own worker.
 * It is imported lazily so the 3 MB decoder is only fetched when needed.
 */
export async function heicToJpeg(file: Blob, quality = 0.92): Promise<Blob> {
  const { heicTo } = await import('heic-to/next');
  return heicTo({ blob: file, type: 'image/jpeg', quality });
}

/** Cheap header check — no Wasm needed. */
export async function looksLikeHeic(file: Blob): Promise<boolean> {
  const bytes = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  if (String.fromCharCode(...bytes.slice(4, 8)) !== 'ftyp') return false;
  const brand = String.fromCharCode(...bytes.slice(8, 12));
  return ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heim', 'heis'].includes(brand);
}

export function isHeicName(name: string): boolean {
  return /\.(heic|heif|avif)$/i.test(name);
}
