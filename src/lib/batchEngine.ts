import { zipSync, type Zippable } from 'fflate';
import { cancelFitJobs, fitPhoto } from './imageEngine';
import { baseName } from './util';

export interface BatchResult {
  blob: Blob;
  count: number;
  failures: string[];
}

export function stopped(): DOMException {
  return new DOMException('Stopped', 'AbortError');
}

/** Resize a pile of photos one at a time, then pack them into a ZIP. */
export async function batchFitPhotos(
  files: File[],
  targetBytes: number,
  onProgress: (message: string) => void,
  signal?: AbortSignal,
): Promise<BatchResult> {
  const entries: Zippable = {};
  const used = new Set<string>();
  const failures: string[] = [];
  signal?.addEventListener('abort', cancelFitJobs, { once: true });

  for (let i = 0; i < files.length; i += 1) {
    if (signal?.aborted) throw stopped();
    const file = files[i];
    onProgress(`Photo ${i + 1} of ${files.length}: ${file.name}`);
    try {
      const result = await fitPhoto(file, { targetBytes });
      if (signal?.aborted) throw stopped();
      let name = `${baseName(file.name)}-small.jpg`;
      if (used.has(name.toLowerCase())) {
        const stem = name.slice(0, -4);
        let n = 2;
        while (used.has(`${stem}-${n}.jpg`.toLowerCase())) n += 1;
        name = `${stem}-${n}.jpg`;
      }
      used.add(name.toLowerCase());
      entries[name] = new Uint8Array(await result.blob.arrayBuffer());
    } catch (error) {
      if (signal?.aborted) throw stopped();
      failures.push(`${file.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (Object.keys(entries).length === 0) {
    throw new Error('None of those photos could be resized.');
  }

  // JPEG is already compressed; level 0 keeps the ZIP step instant.
  const zipped = zipSync(entries, { level: 0 });
  return {
    blob: new Blob([zipped as BlobPart], { type: 'application/zip' }),
    count: Object.keys(entries).length,
    failures,
  };
}
