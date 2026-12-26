import './style.css';
import { batchFitPhotos } from './lib/batchEngine';
import { Cropper, rotateBlob } from './lib/cropper';
import { fitPhoto, type FitResult, type ImageFormat } from './lib/imageEngine';
import { heicToJpeg, isHeicName, looksLikeHeic } from './lib/heicEngine';
import { PASSPORT_PRESETS, type PassportPreset } from './lib/passport';
import { compressPdf, inspectPdfPages, makePdf, makePrintSheet, replacePdfPage, type PdfPage } from './lib/pdfEngine';
import { getPref, markChip, setPref } from './lib/prefs';
import { takeSharedFiles } from './lib/sharedFiles';
import { extractAudio, fitVideo, type AudioFormat } from './lib/videoEngine';
import {
  BRUSH_RADII,
  paintRedacted,
  prepareRedactSource,
  type BrushSize,
  type PreparedSource,
  type RedactFormat,
  type RedactMode,
  type RedactPoint,
  type RedactStroke,
  type RedactTool,
} from './lib/redactEngine';
import { attachShareButton, baseName, downloadBlob, enable, formatBytes, setStatus } from './lib/util';

function stopped(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function byId<T extends Element>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element: ${id}`);
  return el as unknown as T;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function setupDrop(zoneId: string, inputId: string, onFiles: (files: File[]) => void): void {
  const zone = byId<HTMLElement>(zoneId);
  const input = byId<HTMLInputElement>(inputId);

  zone.addEventListener('dragover', (event) => {
    event.preventDefault();
    zone.classList.add('is-over');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('is-over'));
  zone.addEventListener('drop', (event) => {
    event.preventDefault();
    zone.classList.remove('is-over');
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length > 0) onFiles(files);
  });
  input.addEventListener('change', () => {
    const files = Array.from(input.files ?? []);
    if (files.length > 0) onFiles(files);
    input.value = '';
  });
}

function setupCamera(buttonId: string, inputId: string, onFile: (file: File) => void): void {
  const button = byId<HTMLButtonElement>(buttonId);
  const input = byId<HTMLInputElement>(inputId);
  button.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (file) onFile(file);
    input.value = '';
  });
}

/* ------------------------------------------------------------- tool navigation */

const TOOL_NAMES = ['photo', 'passport', 'batch', 'heic', 'pdf', 'compress', 'video', 'redact'] as const;
type ToolName = (typeof TOOL_NAMES)[number];
let currentTool: ToolName = 'photo';

function selectTool(name: ToolName): void {
  currentTool = name;
  for (const tool of TOOL_NAMES) {
    byId<HTMLElement>(`tool-${tool}`).hidden = tool !== name;
  }
  document.querySelectorAll<HTMLButtonElement>('#tool-nav .tool-tab').forEach((button) => {
    const active = button.dataset.tool === name;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  byId<HTMLElement>('tool-nav').scrollIntoView({ behavior: 'auto', block: 'start' });
  if (name === 'passport' && passportCropper.ready) requestAnimationFrame(() => passportCropper.redraw());
  if (name === 'photo' && photoEditorOpen && photoCropper.ready) {
    requestAnimationFrame(() => photoCropper.redraw());
  }
}

byId<HTMLElement>('tool-nav').addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('.tool-tab');
  const name = button?.dataset.tool as ToolName | undefined;
  if (name && TOOL_NAMES.includes(name)) selectTool(name);
});

/* ------------------------------------------------------------------ photo */

let photoFile: File | null = null;
let photoName = 'photo';
let photoResult: Blob | null = null;
let photoPreviewUrl: string | null = null;
let photoOriginalUrl: string | null = null;
let photoEditorOpen = false;
let photoAspect: number | null = null;
let photoFormat: ImageFormat = getPref('photo-format', 'jpeg');

const photoStatus = byId<HTMLElement>('photo-status');
const photoProgress = byId<HTMLElement>('photo-progress');
const photoProgressBar = byId<HTMLElement>('photo-progress-bar');
const photoGo = byId<HTMLButtonElement>('photo-go');
const photoResultBox = byId<HTMLElement>('photo-result');
const photoPreview = byId<HTMLImageElement>('photo-preview');
const photoInputPreview = byId<HTMLImageElement>('photo-input-preview');
const photoCompare = byId<HTMLElement>('photo-compare');
const photoCompareRange = byId<HTMLInputElement>('photo-compare-range');
const photoRetry = byId<HTMLElement>('photo-retry');
const photoCropWrap = byId<HTMLElement>('photo-crop-wrap');
const photoEditToggle = byId<HTMLButtonElement>('photo-edit-toggle');
const photoCropper = new Cropper(
  byId<HTMLElement>('photo-frame'),
  byId<HTMLImageElement>('photo-crop-image'),
  byId<HTMLInputElement>('photo-crop-zoom'),
);

const savedPhotoKb = getPref('photo-kb', 50);
byId<HTMLInputElement>('photo-target').value = String(savedPhotoKb);
markChip('#photo-presets .chip', 'kb', savedPhotoKb);
markChip('#photo-formats .chip', 'format', photoFormat);

function photoDownloadName(): string {
  const ext = photoFormat === 'jpeg' ? 'jpg' : photoFormat;
  return `${photoName}-small.${ext}`;
}

function loadPhoto(file: File): void {
  photoFile = file;
  photoName = baseName(file.name);
  photoResult = null;
  photoResultBox.hidden = true;
  photoRetry.hidden = true;
  photoCompare.hidden = true;
  photoCompareRange.hidden = true;
  if (photoOriginalUrl) URL.revokeObjectURL(photoOriginalUrl);
  photoOriginalUrl = URL.createObjectURL(file);
  photoInputPreview.src = photoOriginalUrl;
  photoInputPreview.hidden = false;
  byId<HTMLElement>('photo-file-name').textContent = `${file.name} · ${formatBytes(file.size)}`;
  setStatus(photoStatus, 'Ready. Pick a size limit and press the button.', 'idle');
  enable(photoGo, true);
  if (photoEditorOpen) void openPhotoEditor();
}

setupDrop('tool-photo', 'photo-file', (files) => loadPhoto(files[0]));
setupCamera('photo-camera', 'photo-camera-input', (file) => loadPhoto(file));

async function openPhotoEditor(): Promise<void> {
  if (!photoFile) {
    setStatus(photoStatus, 'Choose a photo first.', 'error');
    return;
  }
  photoEditorOpen = true;
  photoCropWrap.hidden = false;
  photoEditToggle.classList.add('is-active');
  setStatus(photoStatus, 'Getting the photo ready to crop…', 'busy');
  try {
    let source: Blob = photoFile;
    try {
      const probe = await createImageBitmap(photoFile);
      probe.close();
    } catch {
      source = await heicToJpeg(photoFile, 0.95);
    }
    await photoCropper.load(source);
    photoCropper.setAspect(photoAspect);
    setStatus(photoStatus, 'Drag to frame it, then press “Use this crop”.', 'idle');
  } catch (error) {
    setStatus(photoStatus, `Could not open that photo: ${message(error)}`, 'error');
  }
}

photoEditToggle.addEventListener('click', () => {
  if (photoEditorOpen) {
    photoEditorOpen = false;
    photoCropWrap.hidden = true;
    photoEditToggle.classList.remove('is-active');
    photoCropper.close();
  } else {
    void openPhotoEditor();
  }
});

byId<HTMLElement>('photo-aspects').addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('.chip');
  if (!chip?.dataset.aspect) return;
  document.querySelectorAll<HTMLElement>('#photo-aspects .chip').forEach((el) => {
    el.classList.toggle('is-active', el === chip);
  });
  photoAspect = chip.dataset.aspect === 'original' ? null : Number(chip.dataset.aspect);
  if (photoCropper.ready) photoCropper.setAspect(photoAspect);
});

byId<HTMLButtonElement>('photo-crop-reset').addEventListener('click', () => photoCropper.reset());

byId<HTMLButtonElement>('photo-crop-apply').addEventListener('click', async () => {
  if (!photoCropper.ready) return;
  const cropped = await photoCropper.render(photoCropper.naturalWidth, photoCropper.naturalHeight);
  if (!cropped) {
    setStatus(photoStatus, 'This browser cannot export the crop.', 'error');
    return;
  }
  photoEditorOpen = false;
  photoCropWrap.hidden = true;
  photoEditToggle.classList.remove('is-active');
  photoCropper.close();
  loadPhoto(new File([cropped], `${photoName}-crop.jpg`, { type: 'image/jpeg' }));
  setStatus(photoStatus, 'Crop applied. Pick a size limit and press the button.', 'ok');
});

async function rotatePhoto(degrees: number): Promise<void> {
  if (!photoFile || photoGo.disabled) return;
  setStatus(photoStatus, 'Rotating…', 'busy');
  try {
    const rotated = await rotateBlob(photoFile, degrees);
    loadPhoto(new File([rotated], `${photoName}-rotated.jpg`, { type: 'image/jpeg' }));
    setStatus(photoStatus, 'Rotated. Crop again if you need to.', 'ok');
  } catch (error) {
    setStatus(photoStatus, `Could not rotate it: ${message(error)}`, 'error');
  }
}

byId<HTMLButtonElement>('photo-rotate-left').addEventListener('click', () => { void rotatePhoto(-90); });
byId<HTMLButtonElement>('photo-rotate-right').addEventListener('click', () => { void rotatePhoto(90); });

byId<HTMLElement>('photo-presets').addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('.chip');
  if (!chip) return;
  document.querySelectorAll<HTMLElement>('#photo-presets .chip').forEach((el) => {
    el.classList.toggle('is-active', el === chip);
  });
  const kb = Number(chip.dataset.kb ?? '50');
  byId<HTMLInputElement>('photo-target').value = String(kb);
  setPref('photo-kb', kb);
});

byId<HTMLInputElement>('photo-target').addEventListener('input', (event) => {
  const kb = Number((event.target as HTMLInputElement).value);
  if (Number.isFinite(kb)) setPref('photo-kb', kb);
  document.querySelectorAll<HTMLElement>('#photo-presets .chip').forEach((el) => el.classList.remove('is-active'));
});

byId<HTMLElement>('photo-formats').addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('.chip');
  if (!chip?.dataset.format) return;
  markChip('#photo-formats .chip', 'format', chip.dataset.format);
  photoFormat = chip.dataset.format as ImageFormat;
  setPref('photo-format', photoFormat);
});

async function runPhoto(kb: number): Promise<void> {
  if (!photoFile || photoGo.disabled) return;

  const width = Number(byId<HTMLInputElement>('photo-width').value) || undefined;
  const height = Number(byId<HTMLInputElement>('photo-height').value) || undefined;
  if ((width && !height) || (!width && height)) {
    setStatus(photoStatus, 'Enter both width and height, or leave both empty.', 'error');
    return;
  }

  enable(photoGo, false, 'Working…');
  photoResultBox.hidden = true;
  photoRetry.hidden = true;
  photoCompare.hidden = true;
  photoCompareRange.hidden = true;
  setStatus(photoStatus, 'Starting…', 'busy');
  photoProgress.hidden = false;
  photoProgressBar.style.width = '3%';
  try {
    const result: FitResult = await fitPhoto(photoFile, {
      targetBytes: Math.round(kb * 1024),
      width,
      height,
      format: photoFormat,
      onProgress: (text) => {
        setStatus(photoStatus, text, 'busy');
        const q = text.match(/quality (\d+)/);
        if (q) photoProgressBar.style.width = `${Math.round((1 - Number(q[1]) / 100) * 90 + 5)}%`;
      },
    });
    photoProgressBar.style.width = '100%';
    photoResult = result.blob;
    if (photoPreviewUrl) URL.revokeObjectURL(photoPreviewUrl);
    photoPreviewUrl = URL.createObjectURL(result.blob);
    photoPreview.src = photoPreviewUrl;
    byId<HTMLImageElement>('photo-compare-after').src = photoPreviewUrl;
    if (photoOriginalUrl) byId<HTMLImageElement>('photo-compare-before').src = photoOriginalUrl;
    byId<HTMLElement>('photo-result-size').textContent = formatBytes(result.blob.size);
    const sizeLabel = `${result.width}×${result.height} px`;
    byId<HTMLElement>('photo-result-detail').textContent = result.format === 'png'
      ? `${sizeLabel} · PNG · lossless${result.blob.size > kb * 1024 ? ' · above the size limit' : ''}`
      : result.attempts === 0
        ? `${sizeLabel} · already under the limit`
        : `${sizeLabel} · ${result.format.toUpperCase()} · quality ${result.quality} · ${result.attempts} tries`;
    photoCompare.hidden = false;
    photoCompareRange.hidden = false;
    photoRetry.hidden = false;
    photoResultBox.hidden = false;
    setStatus(photoStatus, `Done — ${formatBytes(result.blob.size)}. Your photo never left this device.`, 'ok');
  } catch (error) {
    setStatus(photoStatus, `Could not resize it: ${message(error)}`, 'error');
  } finally {
    enable(photoGo, true);
    photoProgress.hidden = true;
  }
}

photoGo.addEventListener('click', () => {
  const kb = Number(byId<HTMLInputElement>('photo-target').value);
  if (!Number.isFinite(kb) || kb < 10) {
    setStatus(photoStatus, 'Please enter a size of at least 10 KB.', 'error');
    return;
  }
  void runPhoto(kb);
});

photoRetry.addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('.chip');
  if (!chip?.dataset.kb) return;
  const kb = Number(chip.dataset.kb);
  byId<HTMLInputElement>('photo-target').value = String(kb);
  markChip('#photo-presets .chip', 'kb', kb);
  setPref('photo-kb', kb);
  void runPhoto(kb);
});

photoCompareRange.addEventListener('input', () => {
  photoCompare.style.setProperty('--split', `${photoCompareRange.value}%`);
});

byId<HTMLButtonElement>('photo-download').addEventListener('click', () => {
  if (photoResult) downloadBlob(photoResult, photoDownloadName());
});

attachShareButton(photoResultBox, photoStatus, () => photoResult, photoDownloadName, true);

/* -------------------------------------------------------------- passport */

let passportFile: File | null = null;
let passportPreviewUrl: string | null = null;
let passportResult: Blob | null = null;
let passportSheet: Blob | null = null;
const savedPreset = getPref('passport-preset', 'us');
let passportPreset: PassportPreset = PASSPORT_PRESETS.find((preset) => preset.id === savedPreset) ?? PASSPORT_PRESETS[0];

const passportStatus = byId<HTMLElement>('passport-status');
const passportProgress = byId<HTMLElement>('passport-progress');
const passportProgressBar = byId<HTMLElement>('passport-progress-bar');
const passportGo = byId<HTMLButtonElement>('passport-go');
const passportResultBox = byId<HTMLElement>('passport-result');
const passportCropper = new Cropper(
  byId<HTMLElement>('passport-frame'),
  byId<HTMLImageElement>('passport-image'),
  byId<HTMLInputElement>('passport-zoom'),
);

markChip('#passport-presets .chip', 'preset', passportPreset.id);

function passportSetPreset(preset: PassportPreset): void {
  passportPreset = preset;
  byId<HTMLElement>('passport-size-badge').textContent = `${preset.width} × ${preset.height} px`;
  passportCropper.setAspect(preset.width / preset.height);
}

async function loadPassport(file: File): Promise<void> {
  passportGo.disabled = true;
  setStatus(passportStatus, 'Reading the photo…', 'busy');
  try {
    let source: Blob = file;
    try {
      const probe = await createImageBitmap(file);
      probe.close();
    } catch {
      setStatus(passportStatus, 'Converting an iPhone photo…', 'busy');
      source = await heicToJpeg(file, 0.95);
    }

    await passportCropper.load(source);

    passportFile = file;
    passportResult = null;
    passportSheet = null;
    passportResultBox.hidden = true;
    const passportInputPreview = byId<HTMLImageElement>('passport-input-preview');
    passportInputPreview.src = URL.createObjectURL(file);
    passportInputPreview.hidden = false;
    byId<HTMLElement>('passport-file-name').textContent = `${file.name} · ${formatBytes(file.size)}`;
    byId<HTMLElement>('passport-crop-wrap').hidden = false;
    requestAnimationFrame(() => passportSetPreset(passportPreset));
    setStatus(passportStatus, 'Drag to position, zoom if needed, then press the button.', 'idle');
    passportGo.disabled = false;
  } catch (error) {
    setStatus(passportStatus, `Could not open that photo: ${message(error)}`, 'error');
  }
}

setupDrop('tool-passport', 'passport-file', (files) => {
  void loadPassport(files[0]);
});
setupCamera('passport-camera', 'passport-camera-input', (file) => { void loadPassport(file); });

byId<HTMLElement>('passport-presets').addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('.chip');
  if (!chip) return;
  document.querySelectorAll<HTMLElement>('#passport-presets .chip').forEach((el) => {
    el.classList.toggle('is-active', el === chip);
  });
  const preset = PASSPORT_PRESETS.find((item) => item.id === chip.dataset.preset) ?? PASSPORT_PRESETS[0];
  setPref('passport-preset', preset.id);
  passportSetPreset(preset);
});

byId<HTMLButtonElement>('passport-reset').addEventListener('click', () => passportCropper.reset());

passportGo.addEventListener('click', async () => {
  if (!passportFile || !passportCropper.ready) return;
  enable(passportGo, false, 'Working…');
  passportProgress.hidden = false;
  passportProgressBar.style.width = '10%';
  try {
    setStatus(passportStatus, 'Cropping to the exact size…', 'busy');
    const cropped = await passportCropper.render(passportPreset.width, passportPreset.height);
    if (!cropped) throw new Error('This browser cannot export the crop.');

    const result = await fitPhoto(cropped, {
      targetBytes: 200 * 1024,
      width: passportPreset.width,
      height: passportPreset.height,
      onProgress: (text) => { setStatus(passportStatus, text, 'busy'); passportProgressBar.style.width = '50%'; },
    });
    passportResult = result.blob;
    passportProgressBar.style.width = '70%';

    setStatus(passportStatus, 'Making the print sheet…', 'busy');
    passportSheet = await makePrintSheet(
      {
        blob: result.blob,
        mmWidth: passportPreset.mmWidth,
        mmHeight: passportPreset.mmHeight,
        columns: passportPreset.columns,
        rows: passportPreset.rows,
      },
      (text) => { setStatus(passportStatus, text, 'busy'); passportProgressBar.style.width = '90%'; },
    );

    passportProgressBar.style.width = '100%';
    if (passportPreviewUrl) URL.revokeObjectURL(passportPreviewUrl);
    passportPreviewUrl = URL.createObjectURL(result.blob);
    byId<HTMLImageElement>('passport-preview').src = passportPreviewUrl;
    byId<HTMLElement>('passport-result-size').textContent = formatBytes(result.blob.size);
    byId<HTMLElement>('passport-result-detail').textContent =
      `${passportPreset.width}×${passportPreset.height} px · ${passportPreset.columns * passportPreset.rows} photos on A4`;
    passportResultBox.hidden = false;
    setStatus(passportStatus, 'Done — your photo and print sheet are ready.', 'ok');
  } catch (error) {
    setStatus(passportStatus, `Could not make the photo: ${message(error)}`, 'error');
  } finally {
    enable(passportGo, true);
    passportProgress.hidden = true;
  }
});

byId<HTMLButtonElement>('passport-download').addEventListener('click', () => {
  if (passportResult) downloadBlob(passportResult, 'pocket-passport-photo.jpg');
});
byId<HTMLButtonElement>('passport-sheet-download').addEventListener('click', () => {
  if (passportSheet) downloadBlob(passportSheet, 'pocket-passport-sheet.pdf');
});

attachShareButton(passportResultBox, passportStatus, () => passportResult, () => 'pocket-passport-photo.jpg', true);
attachShareButton(passportResultBox, passportStatus, () => passportSheet, () => 'pocket-passport-sheet.pdf', false);

/* ------------------------------------------------------------------ batch */

let batchFiles: File[] = [];
let batchResult: Blob | null = null;
const batchStatus = byId<HTMLElement>('batch-status');
const batchGo = byId<HTMLButtonElement>('batch-go');
const batchProgress = byId<HTMLElement>('batch-progress');
const batchProgressBar = byId<HTMLElement>('batch-progress-bar');
const batchResultBox = byId<HTMLElement>('batch-result');
const batchStop = byId<HTMLButtonElement>('batch-stop');
let batchController: AbortController | null = null;

const savedBatchKb = getPref('batch-kb', 50);
byId<HTMLInputElement>('batch-target').value = String(savedBatchKb);
markChip('#batch-presets .chip', 'kb', savedBatchKb);

function addBatchFiles(files: File[]): void {
  batchFiles = files.filter(
    (file) => file.type.startsWith('image/') || /\.(heic|heif)$/i.test(file.name),
  );
  if (batchFiles.length === 0) {
    setStatus(batchStatus, 'Those files do not look like photos.', 'error');
    return;
  }
  batchResult = null;
  batchResultBox.hidden = true;
  byId<HTMLElement>('batch-file-name').textContent =
    `${batchFiles.length} photo${batchFiles.length === 1 ? '' : 's'} selected`;
  setStatus(batchStatus, 'Ready. Choose a size and press the button.', 'idle');
  enable(batchGo, true);
}

setupDrop('tool-batch', 'batch-files', addBatchFiles);

byId<HTMLElement>('batch-presets').addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('.chip');
  if (!chip) return;
  document.querySelectorAll<HTMLElement>('#batch-presets .chip').forEach((el) => {
    el.classList.toggle('is-active', el === chip);
  });
  const kb = Number(chip.dataset.kb ?? '50');
  byId<HTMLInputElement>('batch-target').value = String(kb);
  setPref('batch-kb', kb);
});

byId<HTMLInputElement>('batch-target').addEventListener('input', (event) => {
  const kb = Number((event.target as HTMLInputElement).value);
  if (Number.isFinite(kb)) setPref('batch-kb', kb);
  document.querySelectorAll<HTMLElement>('#batch-presets .chip').forEach((el) => el.classList.remove('is-active'));
});

batchStop.addEventListener('click', () => {
  batchController?.abort();
  setStatus(batchStatus, 'Stopping…', 'busy');
});

batchGo.addEventListener('click', async () => {
  if (batchFiles.length === 0) return;
  const kb = Number(byId<HTMLInputElement>('batch-target').value);
  if (!Number.isFinite(kb) || kb < 10) {
    setStatus(batchStatus, 'Please enter a size of at least 10 KB.', 'error');
    return;
  }

  batchController = new AbortController();
  enable(batchGo, false, 'Working…');
  batchStop.hidden = false;
  batchProgress.hidden = false;
  batchProgressBar.style.width = '3%';
  try {
    const result = await batchFitPhotos(batchFiles, Math.round(kb * 1024), (text) => {
      setStatus(batchStatus, text, 'busy');
      const match = text.match(/^Photo (\d+) of (\d+)/);
      if (match) {
        batchProgressBar.style.width = `${Math.round((Number(match[1]) / Number(match[2])) * 100)}%`;
      }
    }, batchController.signal);
    batchResult = result.blob;
    byId<HTMLElement>('batch-result-size').textContent = formatBytes(result.blob.size);
    byId<HTMLElement>('batch-result-detail').textContent =
      `${result.count} photo${result.count === 1 ? '' : 's'} in a ZIP` +
      (result.failures.length ? ` · ${result.failures.length} skipped` : '');
    batchResultBox.hidden = false;
    batchProgressBar.style.width = '100%';
    setStatus(batchStatus, `Done — ${result.count} photos in one ZIP.`, 'ok');
  } catch (error) {
    setStatus(batchStatus, stopped(error) ? 'Stopped. Your finished photos were not saved.' : `Could not resize them: ${message(error)}`, stopped(error) ? 'idle' : 'error');
  } finally {
    batchProgress.hidden = true;
    batchStop.hidden = true;
    batchController = null;
    enable(batchGo, true);
  }
});

byId<HTMLButtonElement>('batch-download').addEventListener('click', () => {
  if (batchResult) downloadBlob(batchResult, 'pocket-photos.zip');
});

attachShareButton(batchResultBox, batchStatus, () => batchResult, () => 'pocket-photos.zip', false);

/* ------------------------------------------------------------------- heic */

let heicFile: File | null = null;
let heicResult: Blob | null = null;
let heicPreviewUrl: string | null = null;

const heicStatus = byId<HTMLElement>('heic-status');
const heicGo = byId<HTMLButtonElement>('heic-go');
const heicResultBox = byId<HTMLElement>('heic-result');
const heicPreview = byId<HTMLImageElement>('heic-preview');
const heicProgress = byId<HTMLElement>('heic-progress');
const heicProgressBar = byId<HTMLElement>('heic-progress-bar');

function loadHeic(file: File): void {
  heicFile = file;
  heicResult = null;
  heicResultBox.hidden = true;
  const heicInputPreview = byId<HTMLImageElement>('heic-input-preview');
  heicInputPreview.src = URL.createObjectURL(file);
  heicInputPreview.hidden = false;
  byId<HTMLElement>('heic-file-name').textContent = `${file.name} · ${formatBytes(file.size)}`;
  setStatus(heicStatus, 'Ready. Tap convert when you are.', 'idle');
  enable(heicGo, true);

  if (!isHeicName(file.name)) {
    void looksLikeHeic(file).then((yes) => {
      if (!yes && heicFile === file) {
        setStatus(heicStatus, 'That does not look like a HEIC photo — but I can still try.', 'idle');
      }
    });
  }
}

setupDrop('tool-heic', 'heic-file', (files) => loadHeic(files[0]));

heicGo.addEventListener('click', async () => {
  if (!heicFile) return;
  enable(heicGo, false, 'Converting…');
  setStatus(heicStatus, 'Converting with libheif (WebAssembly)…', 'busy');
  heicProgress.hidden = false;
  heicProgressBar.style.width = '10%';
  try {
    heicResult = await heicToJpeg(heicFile, 0.92);
    heicProgressBar.style.width = '100%';
    if (heicPreviewUrl) URL.revokeObjectURL(heicPreviewUrl);
    heicPreviewUrl = URL.createObjectURL(heicResult);
    heicPreview.src = heicPreviewUrl;
    byId<HTMLElement>('heic-result-size').textContent = formatBytes(heicResult.size);
    heicResultBox.hidden = false;
    setStatus(heicStatus, 'Done — it is a JPG now. Nothing was uploaded.', 'ok');
  } catch (error) {
    setStatus(heicStatus, `Could not convert it: ${message(error)}`, 'error');
  } finally {
    enable(heicGo, true);
    heicProgress.hidden = true;
  }
});

byId<HTMLButtonElement>('heic-download').addEventListener('click', () => {
  if (heicResult) downloadBlob(heicResult, `${baseName(heicFile?.name ?? 'photo')}.jpg`);
});

attachShareButton(
  heicResultBox,
  heicStatus,
  () => heicResult,
  () => `${baseName(heicFile?.name ?? 'photo')}.jpg`,
  true,
);

/* -------------------------------------------------------------------- pdf */

interface PdfItem extends PdfPage {
  /** Image thumbnails have a blob URL; pages copied from a PDF use a text tile. */
  url?: string;
}

const pdfPages: PdfItem[] = [];
const pdfStatus = byId<HTMLElement>('pdf-status');
const pdfGo = byId<HTMLButtonElement>('pdf-go');
const pdfSplit = byId<HTMLButtonElement>('pdf-split');
const pdfRange = byId<HTMLInputElement>('pdf-range');
const pdfResultBox = byId<HTMLElement>('pdf-result');
let pdfResult: Blob | null = null;
let pdfResultName = 'pocket-documents.pdf';

function isPdfFile(file: File): boolean {
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
}

function turn(value: number): number {
  return ((value % 360) + 360) % 360;
}

async function addPdfFiles(files: File[]): Promise<void> {
  pdfResultBox.hidden = true;
  setStatus(pdfStatus, 'Reading your files…', 'busy');
  try {
    for (const file of files) {
      if (isPdfFile(file)) {
        const count = await inspectPdfPages(file);
        if (count === 0) throw new Error(`${file.name} has no pages.`);
        for (let i = 0; i < count; i += 1) {
          pdfPages.push({
            name: `${baseName(file.name)} · page ${i + 1}`,
            blob: file,
            pdfPage: i,
            rotation: 0,
          });
        }
      } else {
        pdfPages.push({ name: file.name, blob: file, url: URL.createObjectURL(file) });
      }
    }
    renderPdfList();
    const count = pdfPages.length;
    setStatus(pdfStatus, `${count} page${count === 1 ? '' : 's'} ready. Reorder, rotate or keep a range.`, 'idle');
  } catch (error) {
    renderPdfList();
    setStatus(pdfStatus, `Could not read that PDF: ${message(error)}`, 'error');
  }
}

async function rotatePdfPage(index: number, degrees: number): Promise<void> {
  const page = pdfPages[index];
  if (!page) return;
  setStatus(pdfStatus, `Rotating page ${index + 1}…`, 'busy');
  try {
    if (page.pdfPage !== undefined) {
      // Existing PDF pages keep their content; only the page /Rotate is changed.
      page.rotation = turn((page.rotation ?? 0) + degrees);
    } else {
      const rotated = await rotateBlob(page.blob, degrees);
      if (page.url) URL.revokeObjectURL(page.url);
      page.blob = rotated;
      page.url = URL.createObjectURL(rotated);
    }
    renderPdfList();
    setStatus(pdfStatus, `Page ${index + 1} rotated.`, 'ok');
  } catch (error) {
    setStatus(pdfStatus, `Could not rotate that page: ${message(error)}`, 'error');
  }
}

async function extractPdfPage(index: number): Promise<void> {
  const page = pdfPages[index];
  if (!page) return;
  setStatus(pdfStatus, `Saving page ${index + 1}…`, 'busy');
  try {
    const single = await makePdf([{ blob: page.blob, name: page.name, pdfPage: page.pdfPage, rotation: page.rotation }]);
    downloadBlob(single, `page-${index + 1}.pdf`);
    setStatus(pdfStatus, `Page ${index + 1} saved as its own PDF.`, 'ok');
  } catch (error) {
    setStatus(pdfStatus, `Could not save that page: ${message(error)}`, 'error');
  }
}

function renderPdfList(): void {
  const list = byId<HTMLOListElement>('pdf-list');
  list.replaceChildren();
  pdfPages.forEach((page, index) => {
    const li = document.createElement('li');
    let thumb: HTMLElement;
    if (page.url) {
      const img = document.createElement('img');
      img.src = page.url;
      img.alt = `Page ${index + 1}`;
      thumb = img;
    } else {
      thumb = document.createElement('div');
      thumb.className = 'page-thumb';
      thumb.textContent = `PDF ${(page.pdfPage ?? 0) + 1}`;
    }

    const label = document.createElement('span');
    const rotation = page.rotation ? ` · ↻${page.rotation}°` : '';
    label.textContent = `${index + 1}. ${page.name}${rotation}`;

    const actions = document.createElement('div');
    actions.className = 'page-actions';
    const up = document.createElement('button');
    up.type = 'button';
    up.textContent = '↑';
    up.title = 'Move up';
    up.disabled = index === 0;
    up.addEventListener('click', () => {
      [pdfPages[index - 1], pdfPages[index]] = [pdfPages[index], pdfPages[index - 1]];
      renderPdfList();
    });
    const down = document.createElement('button');
    down.type = 'button';
    down.textContent = '↓';
    down.title = 'Move down';
    down.disabled = index === pdfPages.length - 1;
    down.addEventListener('click', () => {
      [pdfPages[index + 1], pdfPages[index]] = [pdfPages[index], pdfPages[index + 1]];
      renderPdfList();
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '✕';
    remove.title = 'Remove';
    remove.addEventListener('click', () => {
      if (page.url) URL.revokeObjectURL(page.url);
      pdfPages.splice(index, 1);
      renderPdfList();
      setStatus(pdfStatus, pdfPages.length ? 'Ready to make a PDF.' : 'Add at least one photo or PDF.', 'idle');
    });

    const rotateLeft = document.createElement('button');
    rotateLeft.type = 'button';
    rotateLeft.textContent = '↺';
    rotateLeft.title = 'Rotate left';
    rotateLeft.addEventListener('click', () => { void rotatePdfPage(index, -90); });
    const rotateRight = document.createElement('button');
    rotateRight.type = 'button';
    rotateRight.textContent = '↻';
    rotateRight.title = 'Rotate right';
    rotateRight.addEventListener('click', () => { void rotatePdfPage(index, 90); });
    const extract = document.createElement('button');
    extract.type = 'button';
    extract.textContent = '⤓';
    extract.title = 'Save this page as a PDF';
    extract.addEventListener('click', () => { void extractPdfPage(index); });

    actions.append(up, down, rotateLeft, rotateRight, extract, remove);
    li.append(thumb, label, actions);
    list.append(li);
  });
  pdfGo.disabled = pdfPages.length === 0;
  pdfSplit.disabled = pdfPages.length === 0;
}

function parsePageRange(text: string, total: number): number[] | null {
  const clean = text.trim();
  if (!clean) return null;
  const indices: number[] = [];
  for (const part of clean.split(',')) {
    const match = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!match) return null;
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : start;
    if (start < 1 || end > total || end < start) return null;
    for (let page = start; page <= end; page += 1) {
      if (!indices.includes(page - 1)) indices.push(page - 1);
    }
  }
  return indices.length > 0 ? indices : null;
}

async function savePdf(pages: PdfItem[], filename: string, detail: string): Promise<void> {
  pdfResult = await makePdf(pages, (text) => setStatus(pdfStatus, text, 'busy'));
  pdfResultName = filename;
  byId<HTMLElement>('pdf-result-size').textContent = formatBytes(pdfResult.size);
  byId<HTMLElement>('pdf-result-detail').textContent = detail;
  pdfResultBox.hidden = false;
  setStatus(pdfStatus, 'Done. Your PDF is ready.', 'ok');
}

setupDrop('tool-pdf', 'pdf-files', (files) => { void addPdfFiles(files); });

pdfGo.addEventListener('click', async () => {
  if (pdfPages.length === 0) return;
  enable(pdfGo, false, 'Making PDF…');
  setStatus(pdfStatus, 'Starting…', 'busy');
  try {
    const count = pdfPages.length;
    await savePdf([...pdfPages], 'pocket-documents.pdf', `${count} page${count === 1 ? '' : 's'}`);
  } catch (error) {
    setStatus(pdfStatus, `Could not make the PDF: ${message(error)}`, 'error');
  } finally {
    enable(pdfGo, true);
  }
});

pdfSplit.addEventListener('click', async () => {
  if (pdfPages.length === 0) return;
  const text = pdfRange.value.trim();
  const indices = parsePageRange(text, pdfPages.length);
  if (!indices) {
    setStatus(pdfStatus, 'Enter pages like 2-5, 8 — within the page count.', 'error');
    return;
  }
  enable(pdfSplit, false, 'Saving…');
  setStatus(pdfStatus, 'Saving the selected pages…', 'busy');
  try {
    const pages = indices.map((index) => pdfPages[index]);
    await savePdf(
      pages,
      'pocket-selected-pages.pdf',
      `${pages.length} page${pages.length === 1 ? '' : 's'} · pages ${text}`,
    );
  } catch (error) {
    setStatus(pdfStatus, `Could not save those pages: ${message(error)}`, 'error');
  } finally {
    enable(pdfSplit, true);
  }
});

byId<HTMLButtonElement>('pdf-download').addEventListener('click', () => {
  if (pdfResult) downloadBlob(pdfResult, pdfResultName);
});

attachShareButton(pdfResultBox, pdfStatus, () => pdfResult, () => pdfResultName, false);

/* ------------------------------------------------------------ PDF shrinking */

let compressFile: File | null = null;
let compressResult: Blob | null = null;
let compressKb: number = getPref('compress-kb', 150);
markChip('#compress-presets .chip', 'kb', compressKb);

const compressStatus = byId<HTMLElement>('compress-status');
const compressProgress = byId<HTMLElement>('compress-progress');
const compressProgressBar = byId<HTMLElement>('compress-progress-bar');
const compressGo = byId<HTMLButtonElement>('compress-go');
const compressResultBox = byId<HTMLElement>('compress-result');

function loadCompress(file: File): void {
  compressFile = file;
  compressResult = null;
  compressResultBox.hidden = true;
  byId<HTMLElement>('compress-file-name').textContent = `${file.name} · ${formatBytes(file.size)}`;
  setStatus(compressStatus, 'Ready. Choose how small each page should be.', 'idle');
  enable(compressGo, true);
}

setupDrop('tool-compress', 'compress-file', (files) => loadCompress(files[0]));

byId<HTMLElement>('compress-presets').addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('.chip');
  if (!chip?.dataset.kb) return;
  document.querySelectorAll<HTMLElement>('#compress-presets .chip').forEach((el) => {
    el.classList.toggle('is-active', el === chip);
  });
  compressKb = Number(chip.dataset.kb);
  setPref('compress-kb', compressKb);
});

compressGo.addEventListener('click', async () => {
  if (!compressFile) return;
  enable(compressGo, false, 'Working…');
  compressProgress.hidden = false;
  compressProgressBar.style.width = '5%';
  try {
    const original = compressFile.size;
    compressResult = await compressPdf(
      { blob: compressFile, targetPerPage: Math.round(compressKb * 1024) },
      (text) => {
        setStatus(compressStatus, text, 'busy');
        const m = text.match(/page (\d+) of (\d+)/i);
        if (m) compressProgressBar.style.width = `${Math.round((Number(m[1]) / Number(m[2])) * 95 + 5)}%`;
      },
    );
    compressProgressBar.style.width = '100%';
    byId<HTMLElement>('compress-result-size').textContent = formatBytes(compressResult.size);
    byId<HTMLElement>('compress-result-detail').textContent =
      `${formatBytes(original)} → ${formatBytes(compressResult.size)} · ${Math.round((1 - compressResult.size / original) * 100)}% smaller`;
    compressResultBox.hidden = false;
    setStatus(compressStatus, 'Done — the pages are unchanged.', 'ok');
  } catch (error) {
    setStatus(compressStatus, `Could not shrink it: ${message(error)}`, 'error');
  } finally {
    enable(compressGo, true);
    compressProgress.hidden = true;
  }
});

byId<HTMLButtonElement>('compress-download').addEventListener('click', () => {
  if (compressResult) downloadBlob(compressResult, `${baseName(compressFile?.name ?? 'document')}-small.pdf`);
});

attachShareButton(
  compressResultBox,
  compressStatus,
  () => compressResult,
  () => `${baseName(compressFile?.name ?? 'document')}-small.pdf`,
  false,
);

/* ------------------------------------------------------------------ video */

let videoFile: File | null = null;
let videoName = 'video';
let videoResult: Blob | null = null;
let videoPreviewUrl: string | null = null;
let audioResult: Blob | null = null;
let audioPreviewUrl: string | null = null;
let audioName = 'audio';

const videoStatus = byId<HTMLElement>('video-status');
const videoGo = byId<HTMLButtonElement>('video-go');
const videoResultBox = byId<HTMLElement>('video-result');
const videoPreview = byId<HTMLVideoElement>('video-preview');
const videoProgress = byId<HTMLElement>('video-progress');
const videoProgressBar = byId<HTMLElement>('video-progress-bar');
const videoStop = byId<HTMLButtonElement>('video-stop');
let videoController: AbortController | null = null;

const videoRetry = byId<HTMLElement>('video-retry');
const audioResultBox = byId<HTMLElement>('audio-result');
const audioPreview = byId<HTMLAudioElement>('audio-preview');
const audioMp3 = byId<HTMLButtonElement>('audio-mp3');
const audioM4a = byId<HTMLButtonElement>('audio-m4a');

const savedVideoMb = getPref('video-mb', 15);
byId<HTMLInputElement>('video-target').value = String(savedVideoMb);
markChip('#video-presets .chip', 'mb', savedVideoMb);
markChip('#audio-extras .chip', 'format', getPref('audio-format', 'mp3'));

function loadVideo(file: File): void {
  videoController?.abort();
  videoFile = file;
  videoName = baseName(file.name);
  audioName = videoName;
  videoResult = null;
  audioResult = null;
  videoResultBox.hidden = true;
  audioResultBox.hidden = true;
  videoRetry.hidden = true;
  videoProgress.hidden = true;
  byId<HTMLElement>('video-file-name').textContent = `${file.name} · ${formatBytes(file.size)}`;
  setStatus(videoStatus, 'Ready. Choose a size limit, or save just the sound.', 'idle');
  enable(videoGo, true);
  audioMp3.disabled = false;
  audioM4a.disabled = false;
}

setupDrop('tool-video', 'video-file', (files) => loadVideo(files[0]));

byId<HTMLElement>('video-presets').addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('.chip');
  if (!chip) return;
  document.querySelectorAll<HTMLElement>('#video-presets .chip').forEach((el) => {
    el.classList.toggle('is-active', el === chip);
  });
  const mb = Number(chip.dataset.mb ?? '15');
  byId<HTMLInputElement>('video-target').value = String(mb);
  setPref('video-mb', mb);
});

byId<HTMLInputElement>('video-target').addEventListener('input', (event) => {
  const mb = Number((event.target as HTMLInputElement).value);
  if (Number.isFinite(mb)) setPref('video-mb', mb);
  document.querySelectorAll<HTMLElement>('#video-presets .chip').forEach((el) => el.classList.remove('is-active'));
});

videoStop.addEventListener('click', () => {
  videoController?.abort();
  setStatus(videoStatus, 'Stopping…', 'busy');
});

audioMp3.addEventListener('click', () => { void runAudio('mp3'); });
audioM4a.addEventListener('click', () => { void runAudio('m4a'); });

async function runAudio(format: AudioFormat): Promise<void> {
  if (!videoFile || videoController) return;
  videoController = new AbortController();
  markChip('#audio-extras .chip', 'format', format);
  setPref('audio-format', format);
  audioMp3.disabled = true;
  audioM4a.disabled = true;
  videoStop.hidden = false;
  videoResultBox.hidden = true;
  audioResultBox.hidden = true;
  videoProgress.hidden = false;
  videoProgressBar.style.width = '3%';
  setStatus(videoStatus, 'Loading the audio engine (first time only)…', 'busy');
  try {
    const result = await extractAudio(videoFile, videoFile.name, format, {
      signal: videoController.signal,
      onProgress: (text, fraction) => {
        setStatus(videoStatus, text, 'busy');
        if (fraction !== undefined) videoProgressBar.style.width = `${Math.round(fraction * 100)}%`;
      },
    });
    audioResult = result.blob;
    audioName = `${videoName}-audio.${format}`;
    if (audioPreviewUrl) URL.revokeObjectURL(audioPreviewUrl);
    audioPreviewUrl = URL.createObjectURL(result.blob);
    audioPreview.src = audioPreviewUrl;
    byId<HTMLElement>('audio-result-size').textContent = formatBytes(result.blob.size);
    byId<HTMLElement>('audio-result-detail').textContent = result.detail;
    audioResultBox.hidden = false;
    videoProgressBar.style.width = '100%';
    setStatus(videoStatus, `Done — ${formatBytes(result.blob.size)} of sound, ready to save.`, 'ok');
  } catch (error) {
    setStatus(videoStatus, stopped(error) ? 'Stopped. No file was saved.' : `Could not save the audio: ${message(error)}`, stopped(error) ? 'idle' : 'error');
  } finally {
    videoProgress.hidden = true;
    videoStop.hidden = true;
    videoController = null;
    audioMp3.disabled = !videoFile;
    audioM4a.disabled = !videoFile;
  }
}

async function runVideo(mb: number): Promise<void> {
  if (!videoFile || videoGo.disabled) return;

  videoController = new AbortController();
  enable(videoGo, false, 'Working…');
  videoStop.hidden = false;
  videoResultBox.hidden = true;
  videoRetry.hidden = true;
  videoProgress.hidden = false;
  videoProgressBar.style.width = '3%';
  setStatus(videoStatus, 'Loading the video engine (first time only)…', 'busy');

  const name = videoFile.name;
  const file = videoFile;
  try {
    const result = await fitVideo(file, name, {
      targetBytes: Math.round(mb * 1024 * 1024),
      signal: videoController.signal,
      onProgress: (text, fraction) => {
        setStatus(videoStatus, text, 'busy');
        if (fraction !== undefined) videoProgressBar.style.width = `${Math.round(fraction * 100)}%`;
      },
    });
    videoResult = result.blob;
    if (videoPreviewUrl) URL.revokeObjectURL(videoPreviewUrl);
    videoPreviewUrl = URL.createObjectURL(result.blob);
    videoPreview.src = videoPreviewUrl;
    byId<HTMLElement>('video-result-size').textContent = formatBytes(result.blob.size);
    const mode = result.engine === 'fast' ? 'fast mode' : result.engine === 'wasm' ? 'Wasm mode' : 'unchanged';
    byId<HTMLElement>('video-result-detail').textContent =
      `${result.detail} · ${mode} · ${result.attempts} attempt${result.attempts === 1 ? '' : 's'}`;
    videoRetry.hidden = false;
    videoResultBox.hidden = false;
    videoProgressBar.style.width = '100%';
    setStatus(videoStatus, `Done — ${formatBytes(result.blob.size)}. Ready to send.`, 'ok');
  } catch (error) {
    setStatus(videoStatus, stopped(error) ? 'Stopped. No file was saved.' : `Could not shrink it: ${message(error)}`, stopped(error) ? 'idle' : 'error');
  } finally {
    videoProgress.hidden = true;
    videoStop.hidden = true;
    videoController = null;
    enable(videoGo, true);
  }
}

videoGo.addEventListener('click', () => {
  const mb = Number(byId<HTMLInputElement>('video-target').value);
  if (!Number.isFinite(mb) || mb < 1) {
    setStatus(videoStatus, 'Please enter a size of at least 1 MB.', 'error');
    return;
  }
  void runVideo(mb);
});

videoRetry.addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('.chip');
  if (!chip?.dataset.mb) return;
  const mb = Number(chip.dataset.mb);
  byId<HTMLInputElement>('video-target').value = String(mb);
  markChip('#video-presets .chip', 'mb', mb);
  setPref('video-mb', mb);
  void runVideo(mb);
});

byId<HTMLButtonElement>('video-download').addEventListener('click', () => {
  if (videoResult) downloadBlob(videoResult, `${videoName}-small.mp4`);
});

attachShareButton(
  videoResultBox,
  videoStatus,
  () => videoResult,
  () => `${videoName}-small.mp4`,
  false,
);

byId<HTMLButtonElement>('audio-download').addEventListener('click', () => {
  if (audioResult) downloadBlob(audioResult, audioName);
});

attachShareButton(audioResultBox, videoStatus, () => audioResult, () => audioName, false);

/* ------------------------------------------------------------- hide details */

let redactFile: File | null = null;
let redactSource: PreparedSource | null = null;
let redactStrokes: RedactStroke[] = [];
let redactDraft: RedactStroke | null = null;
let redactMode: RedactMode = getPref('redact-mode', 'black');
let redactTool: RedactTool = getPref('redact-tool', 'brush');
let redactBrush: BrushSize = getPref('redact-brush', 'medium');
let redactFormat: RedactFormat = getPref('redact-format', 'png');
let redactResult: Blob | null = null;
let redactResultName = 'hidden.png';
let redactImageUrl: string | null = null;
let redactPreviewUrl: string | null = null;
let redactBaseName = 'document';

const redactStatus = byId<HTMLElement>('redact-status');
const redactGo = byId<HTMLButtonElement>('redact-go');
const redactWork = byId<HTMLElement>('redact-work');
const redactStage = byId<HTMLElement>('redact-stage');
const redactImage = byId<HTMLImageElement>('redact-image');
const redactOverlay = byId<SVGSVGElement>('redact-overlay');
const redactResultBox = byId<HTMLElement>('redact-result');
const redactPreview = byId<HTMLImageElement>('redact-preview');
const redactPage = byId<HTMLSelectElement>('redact-page');

markChip('#redact-modes .chip', 'mode', redactMode);
markChip('#redact-tools .chip', 'tool', redactTool);
markChip('#redact-brush .chip', 'size', redactBrush);
markChip('#redact-formats .chip', 'format', redactFormat);

const SVG_NS = 'http://www.w3.org/2000/svg';
const redactHint = byId<HTMLElement>('redact-hint');

function markHint(): string {
  return redactTool === 'brush'
    ? 'Drag over anything you want to hide. The black marker removes it; blur only hides it visually.'
    : 'Drag a rectangle over anything you want to hide. The black marker removes it; blur only hides it visually.';
}

function syncRedactTool(): void {
  byId<HTMLElement>('redact-brush').hidden = redactTool !== 'brush';
  redactHint.textContent = markHint();
}

syncRedactTool();

function addStrokeShape(stroke: RedactStroke): SVGElement {
  const width = redactSource?.width ?? 1;
  const height = redactSource?.height ?? 1;
  const color = stroke.mode === 'black' ? '#000' : 'rgba(0, 133, 116, 0.55)';

  if (stroke.kind === 'shape') {
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('x', String(stroke.rect.x * width));
    rect.setAttribute('y', String(stroke.rect.y * height));
    rect.setAttribute('width', String(stroke.rect.w * width));
    rect.setAttribute('height', String(stroke.rect.h * height));
    rect.setAttribute('fill', color);
    redactOverlay.append(rect);
    return rect;
  }

  const points = stroke.points;
  if (points.length === 1) {
    const dot = document.createElementNS(SVG_NS, 'circle');
    dot.setAttribute('cx', String(points[0].x * width));
    dot.setAttribute('cy', String(points[0].y * height));
    dot.setAttribute('r', String(stroke.radius * width));
    dot.setAttribute('fill', color);
    redactOverlay.append(dot);
    return dot;
  }

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute(
    'd',
    points
      .map((point, index) => `${index === 0 ? 'M' : 'L'}${(point.x * width).toFixed(1)} ${(point.y * height).toFixed(1)}`)
      .join(' '),
  );
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', color);
  path.setAttribute('stroke-width', String(stroke.radius * width * 2));
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  redactOverlay.append(path);
  return path;
}

function drawRedactMarks(): void {
  if (redactSource) {
    redactOverlay.setAttribute('viewBox', `0 0 ${redactSource.width} ${redactSource.height}`);
    redactOverlay.setAttribute('preserveAspectRatio', 'none');
  }
  redactOverlay.replaceChildren();
  for (const stroke of redactStrokes) addStrokeShape(stroke);
  if (redactDraft) addStrokeShape(redactDraft).classList.add('redact-draft');

  // One tappable row per stroke. Kept outside the clipped stage so ✕ is always reachable.
  const list = byId<HTMLElement>('redact-mark-list');
  list.replaceChildren();
  redactStrokes.forEach((mark, index) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip redact-mark';
    chip.dataset.index = String(index);
    chip.dataset.kind = mark.kind;
    const label = document.createElement('span');
    label.textContent = `${mark.kind === 'shape' ? 'Shape' : 'Stroke'} ${index + 1}`;
    const cross = document.createElement('span');
    cross.className = 'mark-x';
    cross.textContent = '✕';
    chip.append(label, cross);
    chip.title = `Remove mark ${index + 1}`;
    chip.addEventListener('click', () => {
      redactStrokes.splice(index, 1);
      drawRedactMarks();
    });
    list.append(chip);
  });
  byId<HTMLElement>('redact-marks').hidden = redactStrokes.length === 0;
  byId<HTMLButtonElement>('redact-undo').disabled = redactStrokes.length === 0;
  byId<HTMLButtonElement>('redact-clear').disabled = redactStrokes.length === 0;
}

byId<HTMLElement>('redact-tools').addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('.chip');
  if (!chip?.dataset.tool) return;
  redactTool = chip.dataset.tool as RedactTool;
  markChip('#redact-tools .chip', 'tool', redactTool);
  setPref('redact-tool', redactTool);
  syncRedactTool();
  if (redactSource) setStatus(redactStatus, redactTool === 'brush' ? 'Paint over anything you want to hide.' : 'Drag a rectangle over anything you want to hide.', 'idle');
});

byId<HTMLElement>('redact-modes').addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('.chip');
  if (!chip?.dataset.mode) return;
  redactMode = chip.dataset.mode as RedactMode;
  markChip('#redact-modes .chip', 'mode', redactMode);
  setPref('redact-mode', redactMode);
});

byId<HTMLElement>('redact-brush').addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('.chip');
  if (!chip?.dataset.size) return;
  redactBrush = chip.dataset.size as BrushSize;
  markChip('#redact-brush .chip', 'size', redactBrush);
  setPref('redact-brush', redactBrush);
});

byId<HTMLElement>('redact-formats').addEventListener('click', (event) => {
  const chip = (event.target as HTMLElement).closest<HTMLButtonElement>('.chip');
  if (!chip?.dataset.format || chip.hidden) return;
  redactFormat = chip.dataset.format as RedactFormat;
  markChip('#redact-formats .chip', 'format', redactFormat);
  setPref('redact-format', redactFormat);
});

byId<HTMLButtonElement>('redact-undo').addEventListener('click', () => {
  redactStrokes.pop();
  drawRedactMarks();
});
byId<HTMLButtonElement>('redact-clear').addEventListener('click', () => {
  redactStrokes = [];
  drawRedactMarks();
});

function stagePoint(event: PointerEvent): { x: number; y: number } {
  const rect = redactStage.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
  };
}

function addPoint(event: PointerEvent): void {
  if (!redactDraft || redactDraft.kind !== 'brush') return;
  const point: RedactPoint = stagePoint(event);
  const last = redactDraft.points[redactDraft.points.length - 1];
  if (Math.hypot(point.x - last.x, point.y - last.y) < 0.002) return;
  redactDraft.points.push(point);
}

redactStage.addEventListener('pointerdown', (event) => {
  if (!redactSource) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  const point = stagePoint(event);
  redactDraft = redactTool === 'brush'
    ? { kind: 'brush', points: [point], radius: BRUSH_RADII[redactBrush], mode: redactMode }
    : { kind: 'shape', rect: { ...point, w: 0, h: 0 }, mode: redactMode };
  redactStage.setPointerCapture(event.pointerId);
  drawRedactMarks();
});

redactStage.addEventListener('pointermove', (event) => {
  if (!redactDraft) return;
  if (redactDraft.kind === 'shape') {
    const point = stagePoint(event);
    redactDraft.rect.w = Math.max(0, point.x - redactDraft.rect.x);
    redactDraft.rect.h = Math.max(0, point.y - redactDraft.rect.y);
  } else {
    const coalesced = event.getCoalescedEvents?.() ?? [];
    for (const sample of coalesced.length > 0 ? coalesced : [event]) addPoint(sample);
  }
  drawRedactMarks();
});

const finishStroke = () => {
  if (redactDraft?.kind === 'shape') {
    if (redactDraft.rect.w > 0.012 && redactDraft.rect.h > 0.012) redactStrokes.push(redactDraft);
  } else if (redactDraft) {
    redactStrokes.push(redactDraft);
  }
  redactDraft = null;
  drawRedactMarks();
};
redactStage.addEventListener('pointerup', finishStroke);
redactStage.addEventListener('pointercancel', finishStroke);

async function loadRedact(file: File, pageIndex = 0): Promise<void> {
  redactGo.disabled = true;
  redactResultBox.hidden = true;
  setStatus(redactStatus, 'Getting your file ready…', 'busy');
  try {
    const source = await prepareRedactSource(file, pageIndex);
    redactFile = file;
    redactSource = source;
    redactBaseName = baseName(file.name);
    byId<HTMLElement>('redact-file-name').textContent = `${file.name} · ${formatBytes(file.size)}`;
    if (redactImageUrl) URL.revokeObjectURL(redactImageUrl);
    redactImageUrl = URL.createObjectURL(source.image);
    redactImage.src = redactImageUrl;
    redactStrokes = [];
    redactDraft = null;
    drawRedactMarks();
    redactWork.hidden = false;

    const isPdf = source.isPdf;
    byId<HTMLElement>('redact-page-field').hidden = !isPdf || source.pageCount < 2;
    byId<HTMLButtonElement>('redact-pdf-chip').hidden = !isPdf;
    byId<HTMLElement>('redact-pdf-note').hidden = !isPdf;
    if (isPdf && source.pageCount > 1) {
      redactPage.replaceChildren();
      for (let i = 0; i < source.pageCount; i += 1) {
        const option = document.createElement('option');
        option.value = String(i);
        option.textContent = `Page ${i + 1} of ${source.pageCount}`;
        redactPage.append(option);
      }
      redactPage.value = String(pageIndex);
    }
    if (!isPdf && redactFormat === 'pdf') {
      redactFormat = 'png';
      setPref('redact-format', redactFormat);
      markChip('#redact-formats .chip', 'format', redactFormat);
    }
    setStatus(redactStatus, markHint(), 'idle');
    redactGo.disabled = false;
  } catch (error) {
    setStatus(redactStatus, `Could not open that file: ${message(error)}`, 'error');
  }
}

setupDrop('tool-redact', 'redact-file', (files) => { void loadRedact(files[0]); });

redactPage.addEventListener('change', () => {
  if (!redactFile || !redactSource?.isPdf) return;
  void loadRedact(redactFile, Number(redactPage.value));
});

redactGo.addEventListener('click', async () => {
  if (!redactSource) return;
  if (redactStrokes.length === 0) {
    setStatus(redactStatus, 'Paint at least one stroke over what you want to hide.', 'error');
    return;
  }
  redactGo.disabled = true;
  setStatus(redactStatus, 'Applying your changes…', 'busy');
  try {
    const painted = await paintRedacted(
      redactSource.image,
      redactStrokes,
      redactFormat === 'jpeg' ? 'jpeg' : 'png',
    );
    let blob = painted;
    if (redactFormat === 'pdf' && redactSource.isPdf && redactSource.pdfBytes) {
      const original = new Blob([redactSource.pdfBytes as BlobPart], { type: 'application/pdf' });
      blob = await replacePdfPage(original, redactSource.pageIndex, painted, (text) => {
        setStatus(redactStatus, text, 'busy');
      });
    }
    const ext = redactFormat === 'jpeg' ? 'jpg' : redactFormat;
    redactResult = blob;
    redactResultName = `${redactBaseName}-hidden.${ext}`;
    if (redactPreviewUrl) URL.revokeObjectURL(redactPreviewUrl);
    redactPreviewUrl = URL.createObjectURL(painted);
    redactPreview.src = redactPreviewUrl;
    byId<HTMLElement>('redact-result-size').textContent = formatBytes(blob.size);
    byId<HTMLElement>('redact-result-detail').textContent =
      `${redactStrokes.length} stroke${redactStrokes.length === 1 ? '' : 's'} · ${redactFormat.toUpperCase()}`;
    redactResultBox.hidden = false;
    setStatus(redactStatus, `Done — ${redactStrokes.length} area${redactStrokes.length === 1 ? '' : 's'} hidden.`, 'ok');
  } catch (error) {
    setStatus(redactStatus, `Could not apply those changes: ${message(error)}`, 'error');
  } finally {
    redactGo.disabled = false;
  }
});

byId<HTMLButtonElement>('redact-download').addEventListener('click', () => {
  if (redactResult) downloadBlob(redactResult, redactResultName);
});

attachShareButton(redactResultBox, redactStatus, () => redactResult, () => redactResultName, false);

/* ------------------------------------------------------------ paste images */

function pastedFile(file: File): File {
  if (file.name && !/^image\.(png|jpe?g|webp)$/i.test(file.name)) return file;
  const ext = file.type === 'image/jpeg' ? 'jpg' : file.type === 'image/png' ? 'png' : 'heic';
  return new File([file], `pasted-photo.${ext}`, { type: file.type });
}

window.addEventListener('paste', (event) => {
  const files = Array.from(event.clipboardData?.files ?? [])
    .filter((file) => file.type.startsWith('image/') || /\.(heic|heif)$/i.test(file.name))
    .map(pastedFile);
  if (files.length === 0) return;

  event.preventDefault();
  const tool = currentTool === 'video' ? 'photo' : currentTool;
  if (tool === 'photo') loadPhoto(files[0]);
  else if (tool === 'passport') void loadPassport(files[0]);
  else if (tool === 'batch') addBatchFiles(files);
  else if (tool === 'heic') loadHeic(files[0]);
  else if (tool === 'pdf') addPdfFiles(files);
  else if (tool === 'redact') void loadRedact(files[0]);
});

/* ------------------------------------------------- share sheet + install */

async function consumeSharedFiles(): Promise<void> {
  if (!new URLSearchParams(location.search).has('shared')) return;
  history.replaceState(null, '', location.pathname);
  try {
    const files = await takeSharedFiles();
    if (files.length === 0) return;
    const pdfFiles = files.filter(isPdfFile);
    const video = files.find((file) => file.type.startsWith('video/'));
    const documentsOnly = files.every(
      (file) => isPdfFile(file) || file.type.startsWith('image/') || /\.(heic|heif)$/i.test(file.name),
    );
    if (pdfFiles.length > 0 && documentsOnly && files.length > 1) {
      selectTool('pdf');
      await addPdfFiles(files);
    } else if (pdfFiles.length === 1) {
      selectTool('compress');
      loadCompress(pdfFiles[0]);
    } else if (video) {
      selectTool('video');
      loadVideo(video);
    } else if (files.length === 1 && isHeicName(files[0].name)) {
      selectTool('heic');
      loadHeic(files[0]);
    } else if (files.length > 1) {
      selectTool('batch');
      addBatchFiles(files);
    } else {
      selectTool('photo');
      loadPhoto(files[0]);
    }
  } catch (error) {
    console.warn('[pocket] Could not read shared files:', error);
  }
}

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
}

const installButton = byId<HTMLButtonElement>('install-button');
let installPrompt: InstallPromptEvent | null = null;
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  installPrompt = event as InstallPromptEvent;
  installButton.hidden = false;
});
installButton.addEventListener('click', async () => {
  if (!installPrompt) return;
  await installPrompt.prompt();
  installButton.hidden = true;
  installPrompt = null;
});

/* ------------------------------------------------------------ offline mode */

const OFFLINE_KEY = 'pocket-offline-v2';
// Keep in sync with public/sw.js.
const CACHE_NAME = 'pocket-v2';
const offlineButton = byId<HTMLButtonElement>('offline-button');
const offlineStatus = byId<HTMLElement>('offline-status');

function refreshOfflineUi(): void {
  const done = localStorage.getItem(OFFLINE_KEY) === '1';
  offlineButton.textContent = done ? 'Offline pack ready ✓' : 'Download for offline use';
  offlineButton.disabled = done;
  if (done) offlineStatus.textContent = 'Every tool is saved here — no internet needed.';
}

/** Resolve the list from the web manifest link, so subpath deploys just work. */
function offlineManifestUrl(): string {
  const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (link?.href) {
    const url = new URL(link.href);
    if (/manifest\.webmanifest$/i.test(url.pathname)) {
      url.pathname = url.pathname.replace(/manifest\.webmanifest$/i, 'cache-manifest.json');
      return url.href;
    }
  }
  return new URL('cache-manifest.json', new URL('.', document.baseURI)).href;
}

/** A host SPA fallback can cache index.html under the manifest URL. Remove it. */
async function clearStaleManifest(url: string): Promise<void> {
  const manifestPath = new URL(url).pathname;
  const cache = await caches.open(CACHE_NAME);
  const keys = await cache.keys();
  await Promise.all(
    keys
      .filter((request) => {
        const cached = new URL(request.url);
        return cached.origin === location.origin && cached.pathname === manifestPath;
      })
      .map((request) => cache.delete(request)),
  );
}

async function readManifest(url: string): Promise<string[]> {
  // Cache-bust so a service worker cannot hand back an old HTML response.
  const bust = `${url}${url.includes('?') ? '&' : '?'}v=${Date.now()}`;
  const response = await fetch(bust, { cache: 'no-store' });
  if (!response.ok) throw new Error('The offline pack is missing from this build.');
  const text = await response.text();
  const invalid = () => new Error(
    'The offline list was not returned as JSON. Upload the whole dist/ folder, including cache-manifest.json, then republish.',
  );
  if (!text.trimStart().startsWith('[')) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid();
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new Error('The offline list in this build is invalid.');
  }
  return parsed;
}

refreshOfflineUi();

offlineButton.addEventListener('click', async () => {
  offlineButton.disabled = true;
  offlineButton.textContent = 'Downloading…';
  setStatus(offlineStatus, 'Getting the list of files…', 'busy');
  try {
    if (!('caches' in window)) throw new Error('This browser cannot save files for offline use.');
    const manifestUrl = offlineManifestUrl();
    await clearStaleManifest(manifestUrl);
    const urls = await readManifest(manifestUrl);
    const base = new URL('.', manifestUrl);
    const all = ['./', './index.html', ...urls].map((url) => new URL(url, base).href);

    const cache = await caches.open(CACHE_NAME);
    for (let i = 0; i < all.length; i += 1) {
      await cache.add(new Request(all[i], { cache: 'reload' }));
      setStatus(offlineStatus, `Saved ${i + 1} of ${all.length} files…`, 'busy');
    }

    localStorage.setItem(OFFLINE_KEY, '1');
    refreshOfflineUi();
    setStatus(offlineStatus, 'Done — Pocket now works without internet.', 'ok');
  } catch (error) {
    offlineButton.disabled = false;
    offlineButton.textContent = 'Download for offline use';
    setStatus(offlineStatus, `Could not save for offline use: ${message(error)}`, 'error');
  }
});

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {
      // Offline caching is a bonus; the app still works without it.
    });
  });
}

void consumeSharedFiles();

/* ---------------------------------------------------------------- theme toggle */

const themeToggle = byId<HTMLButtonElement>('theme-toggle');

const osDark = window.matchMedia('(prefers-color-scheme: dark)');

function applyTheme(theme: 'light' | 'dark' | 'auto'): void {
  const root = document.documentElement;
  const dark = theme === 'dark' || (theme === 'auto' && osDark.matches);
  root.dataset.theme = dark ? 'dark' : 'light';
  themeToggle.textContent = dark ? '☀️' : '🌙';
  themeToggle.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
}

let currentThemePref: 'light' | 'dark' | 'auto' = (localStorage.getItem('theme') ?? 'auto') as 'light' | 'dark' | 'auto';
applyTheme(currentThemePref);

osDark.addEventListener('change', () => {
  if (currentThemePref === 'auto') applyTheme('auto');
});

themeToggle.addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme === 'dark';
  currentThemePref = dark ? 'light' : 'dark';
  localStorage.setItem('theme', currentThemePref);
  applyTheme(currentThemePref);
});
