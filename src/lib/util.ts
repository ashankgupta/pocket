export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function baseName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function setStatus(el: HTMLElement, message: string, tone: 'idle' | 'busy' | 'ok' | 'error' = 'idle'): void {
  el.textContent = message;
  el.dataset.tone = tone;
}

export function enable(button: HTMLButtonElement, on: boolean, busyLabel?: string): void {
  if (on) {
    button.disabled = false;
    if (button.dataset.originalLabel) {
      button.textContent = button.dataset.originalLabel;
    }
  } else {
    if (!button.dataset.originalLabel) button.dataset.originalLabel = button.textContent ?? '';
    button.disabled = true;
    if (busyLabel) button.textContent = busyLabel;
  }
}

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export type ShareOutcome = 'shared' | 'copied' | 'unsupported';

async function asPng(blob: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This browser cannot copy the image.');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!png) throw new Error('This browser cannot copy the image.');
  return png;
}

/** Share to another app, copy an image, or tell the caller to download instead. */
export async function shareBlob(blob: Blob, filename: string, image: boolean): Promise<ShareOutcome> {
  const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });

  if (
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function' &&
    navigator.canShare({ files: [file] })
  ) {
    try {
      await navigator.share({ files: [file] });
      return 'shared';
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return 'shared';
    }
  }

  if (image && typeof navigator.clipboard?.write === 'function' && typeof ClipboardItem !== 'undefined') {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': await asPng(blob) })]);
      return 'copied';
    } catch {
      // Clipboard images need permission; downloading still works.
    }
  }

  return 'unsupported';
}

/** Add a share/copy button to a result card. Falls back to a normal download. */
export function attachShareButton(
  box: HTMLElement,
  status: HTMLElement | null,
  getBlob: () => Blob | null,
  filename: () => string,
  image: boolean,
): void {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'download share-button';
  button.textContent = image ? 'Copy / share' : 'Share';
  button.addEventListener('click', async () => {
    const blob = getBlob();
    if (!blob) return;
    const name = filename();
    const original = button.textContent ?? '';
    button.disabled = true;
    button.textContent = 'Working…';
    try {
      const outcome = await shareBlob(blob, name, image);
      if (outcome === 'unsupported') {
        downloadBlob(blob, name);
        if (status) setStatus(status, 'Your browser cannot share here — saved a download instead.', 'idle');
      } else {
        button.textContent = outcome === 'copied' ? 'Copied ✓' : 'Shared ✓';
        setTimeout(() => {
          button.textContent = original;
        }, 2200);
      }
    } catch (error) {
      if (status) setStatus(status, `Could not share: ${error instanceof Error ? error.message : String(error)}`, 'error');
      downloadBlob(blob, name);
    } finally {
      button.disabled = false;
    }
  });
  box.append(button);
}
