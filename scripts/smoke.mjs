import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { PDFDocument } from 'pdf-lib';

const ASSETS = '/tmp/opencode/pocket-test';

// A scanned-looking PDF: one full-page JPEG, the shape a scanner produces.
async function makeScanFixture() {
  const doc = await PDFDocument.create();
  const image = await doc.embedJpg(readFileSync(`${ASSETS}/test.jpg`));
  const page = doc.addPage([image.width, image.height]);
  page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
  writeFileSync(`${ASSETS}/scan.pdf`, await doc.save());
}
// A small multi-page PDF for merge, rotate and page-range checks.
async function makeMultipageFixture() {
  const doc = await PDFDocument.create();
  const image = await doc.embedJpg(readFileSync(`${ASSETS}/test.jpg`));
  for (let i = 0; i < 3; i += 1) {
    const page = doc.addPage([image.width, image.height]);
    page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
  }
  writeFileSync(`${ASSETS}/multipage.pdf`, await doc.save());
}

const ORIGIN = 'http://127.0.0.1:4173';

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServer() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(ORIGIN);
      if (response.ok) return;
    } catch {
      // Not up yet.
    }
    await wait(250);
  }
  throw new Error('Preview server did not start.');
}

function kbValue(text) {
  const match = text.match(/([\d.]+)\s*KB/);
  return match ? Number(match[1]) : Number.NaN;
}

async function paintRedactStroke(page, x1, y1, x2, y2) {
  await page.locator('#redact-stage').scrollIntoViewIfNeeded();
  const box = await page.locator('#redact-stage').boundingBox();
  await page.mouse.move(box.x + box.width * x1, box.y + box.height * y1);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * x2, box.y + box.height * y2, { steps: 14 });
  await page.mouse.up();
}

function pixelAt(page, selector, fx, fy) {
  return page.locator(selector).evaluate(async (img, [px, py]) => {
    const blob = await (await fetch(img.src)).blob();
    const bitmap = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    return Array.from(ctx.getImageData(Math.floor(bitmap.width * px), Math.floor(bitmap.height * py), 1, 1).data);
  }, [fx, fy]);
}

const server = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', '4173'], {
  stdio: 'ignore',
});

let browser;
try {
  await makeScanFixture();
  await makeMultipageFixture();
  await waitForServer();
  browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
  const page = await browser.newPage();
  const selectTool = (name) => page.locator(`#tool-nav .tool-tab[data-tool="${name}"]`).click();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(ORIGIN, { waitUntil: 'networkidle' });

  const heading = await page.locator('h1').innerText();
  if (!heading.includes('Make files small')) throw new Error(`Unexpected heading: ${heading}`);
  console.log('✓ page loads');

  const creditText = await page.locator('footer .footer-credit').innerText();
  const creditUrl = await page.locator('footer .footer-credit a').getAttribute('href');
  if (!creditText.includes('Ashank Gupta') || creditUrl !== 'https://github.com/ashankgupta') {
    throw new Error(`Maker credit is wrong: "${creditText}" → ${creditUrl}`);
  }
  console.log('✓ footer credits Ashank Gupta with the right GitHub URL');

  await page.locator('#photo-file').setInputFiles(`${ASSETS}/test.jpg`);

  // Keep pinging the page while Wasm works. A blocked main thread would stall these.
  const pings = [];
  const monitor = (async () => {
    for (let i = 0; i < 400; i += 1) {
      const start = Date.now();
      await page.evaluate(() => performance.now());
      pings.push(Date.now() - start);
      await wait(12);
      if (await page.locator('#photo-result').isVisible()) break;
    }
  })();

  const photoStart = Date.now();
  await page.locator('#photo-go').click();
  await page.locator('#photo-result').waitFor({ state: 'visible', timeout: 90_000 });
  const photoMs = Date.now() - photoStart;
  await monitor;
  const worstPing = Math.max(0, ...pings);
  if (worstPing > 1000) throw new Error(`Main thread blocked for ${worstPing}ms`);

  const photoSizeText = await page.locator('#photo-result-size').innerText();
  const photoStatus = await page.locator('#photo-status').innerText();
  console.log(`  photo result: "${photoSizeText}" · status: "${photoStatus}"`);
  const photoSize = kbValue(photoSizeText);
  if (!Number.isFinite(photoSize) || photoSize > 50) throw new Error(`Photo too big: ${photoSize} KB`);
  console.log(`✓ photo fits 50 KB (${photoSize} KB) in ${photoMs}ms`);
  console.log(`✓ UI stayed responsive during resize (worst ping ${worstPing}ms, ${pings.length} checks)`);

  // The result offers an in-place comparison, a share button, and smaller re-runs.
  if (!(await page.locator('#photo-compare').isVisible())) throw new Error('Before/after slider is missing.');
  await page.locator('#photo-compare-range').fill('80');
  const split = await page.locator('#photo-compare').evaluate((el) => el.style.getPropertyValue('--split'));
  if (split !== '80%') throw new Error(`Compare slider did not move: ${split}`);
  if ((await page.locator('#photo-result .share-button').count()) !== 1) {
    throw new Error('Photo result has no copy/share button.');
  }
  console.log('✓ before/after slider and copy/share button are present');

  await page.locator('#photo-retry .chip[data-kb="20"]').click();
  await page.locator('#photo-result').waitFor({ state: 'hidden', timeout: 5000 });
  await page.locator('#photo-result').waitFor({ state: 'visible', timeout: 90_000 });
  const retried = kbValue(await page.locator('#photo-result-size').innerText());
  if (!Number.isFinite(retried) || retried > 20) throw new Error(`Retry missed 20 KB: ${retried} KB`);
  if ((await page.locator('#photo-target').inputValue()) !== '20') throw new Error('Retry did not update the size field.');
  console.log(`✓ retry from the same file hit ${retried} KB without re-uploading`);

  // Pasting a screenshot should load it into the active tool.
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 300;
    canvas.height = 300;
    canvas.getContext('2d').fillRect(0, 0, 300, 300);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'image.png', { type: 'image/png' }));
    window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true }));
  });
  await page.waitForFunction(() => document.querySelector('#photo-file-name').textContent.includes('pasted-photo'));
  console.log('✓ pasted screenshot loaded into the active tool');

  // Crop, rotate and camera capture all feed the same photo pipeline.
  await page.locator('#photo-file').setInputFiles(`${ASSETS}/test.jpg`);
  await page.locator('#photo-edit-toggle').click();
  await page.locator('#photo-crop-wrap').waitFor({ state: 'visible' });
  await wait(300);
  await page.locator('#photo-aspects .chip[data-aspect="1"]').click();
  await page.locator('#photo-crop-apply').click();
  await page.waitForFunction(() => document.querySelector('#photo-file-name').textContent.includes('-crop.jpg'));
  await page.locator('#photo-edit-toggle').click();
  await page.locator('#photo-crop-wrap').waitFor({ state: 'visible' });
  await wait(200);
  await page.locator('#photo-rotate-right').click();
  await page.waitForFunction(() => document.querySelector('#photo-file-name').textContent.includes('rotated'));
  await page.locator('#photo-camera-input').setInputFiles(`${ASSETS}/test.jpg`);
  await page.waitForFunction(() => document.querySelector('#photo-file-name').textContent.includes('test.jpg'));
  console.log('✓ crop picker and camera input load into the photo tool');

  // WebP and PNG output use the browser's own encoders, inside the image worker.
  for (const [format, mime] of [['webp', 'image/webp'], ['png', 'image/png']]) {
    await selectTool('photo');
    await page.locator('#photo-file').setInputFiles(`${ASSETS}/test.jpg`);
    await page.locator(`#photo-formats .chip[data-format="${format}"]`).click();
    await page.locator('#photo-go').click();
    await page.locator('#photo-result').waitFor({ state: 'visible', timeout: 90_000 });
    const type = await page.locator('#photo-preview').evaluate(async (img) => {
      const response = await fetch(img.src);
      return (await response.blob()).type;
    });
    if (type !== mime) throw new Error(`${format} output had type ${type}`);
    const saved = page.waitForEvent('download');
    await page.locator('#photo-download').click();
    if (!(await saved).suggestedFilename().endsWith(`.${format}`)) {
      throw new Error(`${format} result downloaded with the wrong extension.`);
    }
    console.log(`✓ photo saves as ${format.toUpperCase()}`);
  }

  // A half-transparent PNG must stay half-transparent after resizing and PNG encoding.
  const transparentPng = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#e11d48';
    ctx.fillRect(0, 0, 32, 64);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.locator('#photo-file').setInputFiles({
    name: 'transparent.png',
    mimeType: 'image/png',
    buffer: Buffer.from(transparentPng, 'base64'),
  });
  await page.locator('#photo-formats .chip[data-format="png"]').click();
  await page.locator('#photo-go').click();
  await page.locator('#photo-result').waitFor({ state: 'visible', timeout: 90_000 });
  const alpha = await page.locator('#photo-preview').evaluate(async (img) => {
    const blob = await (await fetch(img.src)).blob();
    const bitmap = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    return {
      left: ctx.getImageData(Math.floor(bitmap.width * 0.25), Math.floor(bitmap.height / 2), 1, 1).data[3],
      right: ctx.getImageData(Math.floor(bitmap.width * 0.75), Math.floor(bitmap.height / 2), 1, 1).data[3],
    };
  });
  if (alpha.left < 250 || alpha.right > 5) {
    throw new Error(`PNG output lost transparency: ${JSON.stringify(alpha)}`);
  }
  console.log('✓ PNG output keeps transparency');

  await page.locator('#photo-formats .chip[data-format="jpeg"]').click();

  // A JPEG carrying a GPS comment must come out clean.
  await page.locator('#photo-file').setInputFiles(`${ASSETS}/test-exif.jpg`);
  await page.locator('#photo-go').click();
  await page.locator('#photo-result').waitFor({ state: 'visible', timeout: 90_000 });
  await page.waitForFunction(() => {
    const image = document.querySelector('#photo-preview');
    return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0;
  });
  const leaked = await page.evaluate(async () => {
    const url = document.querySelector('#photo-preview').src;
    const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
    let text = '';
    for (const byte of bytes) text += String.fromCharCode(byte);
    return { gps: text.includes('GPS'), exif: text.includes('Exif') };
  });
  if (leaked.gps || leaked.exif) throw new Error('Metadata survived the resize.');
  console.log('✓ hidden GPS/metadata stripped from JPEG');

  // Exact-size passport crop plus a physical-size print sheet.
  await selectTool('passport');
  await page.locator('#passport-file').setInputFiles(`${ASSETS}/test.jpg`);
  await page.locator('#passport-go').click();
  await page.locator('#passport-result').waitFor({ state: 'visible', timeout: 120_000 });
  await page.waitForFunction(() => {
    const image = document.querySelector('#passport-preview');
    return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0;
  });
  const passportDetail = await page.locator('#passport-result-detail').innerText();
  if (!passportDetail.includes('600×600 px')) throw new Error(`Wrong passport size: ${passportDetail}`);
  const passportDims = await page.locator('#passport-preview').evaluate((img) => [img.naturalWidth, img.naturalHeight]);
  if (passportDims[0] !== 600 || passportDims[1] !== 600) {
    throw new Error(`Wrong passport dimensions: ${passportDims}`);
  }
  console.log('✓ passport photo cropped to 600×600 with A4 sheet');

  // Batch resize produces a single ZIP.
  await selectTool('batch');
  await page.locator('#batch-files').setInputFiles([`${ASSETS}/test.jpg`, `${ASSETS}/test-exif.jpg`]);
  await page.locator('#batch-go').click();
  await page.locator('#batch-result').waitFor({ state: 'visible', timeout: 180_000 });
  const batchDetail = await page.locator('#batch-result-detail').innerText();
  if (!batchDetail.includes('2 photos')) throw new Error(`Unexpected batch result: ${batchDetail}`);
  console.log(`✓ batch resize packed 2 photos into one ZIP (${await page.locator('#batch-result-size').innerText()})`);

  await page.locator('#batch-files').setInputFiles(Array(8).fill(`${ASSETS}/test.jpg`));
  await page.locator('#batch-go').click();
  await page.locator('#batch-stop').click();
  await page.waitForFunction(() => document.querySelector('#batch-status').textContent.includes('Stopped'));
  console.log('✓ a long batch can be stopped');

  const manifest = await page.evaluate(async (origin) => {
    const response = await fetch(`${origin}/cache-manifest.json`);
    return response.ok ? await response.json() : null;
  }, ORIGIN);
  if (!Array.isArray(manifest) || manifest.length < 5) throw new Error('Offline manifest is missing or too small.');
  console.log(`✓ offline pack lists ${manifest.length} cached files`);

  // A host SPA fallback can cache index.html as the manifest. The button must recover.
  await page.evaluate(async (origin) => {
    const cache = await caches.open('pocket-v2');
    const url = `${origin}/cache-manifest.json`;
    await cache.put(url, new Response('<html>not the manifest</html>', {
      headers: { 'content-type': 'text/html' },
    }));
    await cache.put(`${url}?v=stale`, new Response('<html>still not the manifest</html>', {
      headers: { 'content-type': 'text/html' },
    }));
  }, ORIGIN);
  await page.locator('#offline-button').click();
  await page.waitForFunction(
    () => document.querySelector('#offline-status').textContent.startsWith('Done'),
    null,
    { timeout: 90_000 },
  );
  console.log('✓ offline button replaces a stale HTML manifest and still saves the pack');

  await selectTool('heic');
  await page.locator('#heic-file').setInputFiles(`${ASSETS}/sample.heic`);
  await page.locator('#heic-go').click();
  await page.locator('#heic-result').waitFor({ state: 'visible', timeout: 90_000 });
  console.log(`✓ HEIC converted (${await page.locator('#heic-result-size').innerText()})`);

  await selectTool('pdf');
  await page.locator('#pdf-files').setInputFiles([`${ASSETS}/test.jpg`, `${ASSETS}/test.jpg`]);
  await page.locator('#pdf-go').click();
  await page.locator('#pdf-result').waitFor({ state: 'visible', timeout: 60_000 });
  const pdfDetail = await page.locator('#pdf-result-detail').innerText();
  if (!pdfDetail.includes('2 pages')) throw new Error(`Unexpected PDF detail: ${pdfDetail}`);
  console.log('✓ two photos merged into one PDF');

  await page.locator('#pdf-list li .page-actions button[title="Rotate right"]').first().click();
  await page.waitForFunction(() => document.querySelector('#pdf-status').textContent.includes('rotated'));
  const rotatedPage = await page.locator('#pdf-list img').first().evaluate((img) => [img.naturalWidth, img.naturalHeight]);
  if (rotatedPage[0] >= rotatedPage[1]) throw new Error(`Page did not rotate: ${rotatedPage}`);
  const extracted = page.waitForEvent('download');
  await page.locator('#pdf-list li .page-actions button[title="Save this page as a PDF"]').first().click();
  if ((await extracted).suggestedFilename() !== 'page-1.pdf') throw new Error('Page extract download failed.');
  console.log('✓ PDF pages rotate and save individually');

  await page.locator('#pdf-files').setInputFiles(`${ASSETS}/multipage.pdf`);
  await page.waitForFunction(() => document.querySelectorAll('#pdf-list li').length === 5);
  if ((await page.locator('#pdf-list .page-thumb').count()) !== 3) {
    throw new Error('PDF pages did not appear in the page list.');
  }
  await page.locator('#pdf-go').click();
  await page.locator('#pdf-result').waitFor({ state: 'visible', timeout: 60_000 });
  if (!(await page.locator('#pdf-result-detail').innerText()).includes('5 pages')) {
    throw new Error('Merging photos with an existing PDF produced the wrong page count.');
  }
  console.log('✓ existing PDF pages merge with photos into one PDF');

  await page.locator('#pdf-list li').nth(3).locator('button[title="Rotate right"]').click();
  await page.waitForFunction(() => document.querySelectorAll('#pdf-list li')[3].textContent.includes('↻90°'));
  await page.locator('#pdf-range').fill('4-5');
  await page.locator('#pdf-split').click();
  await page.waitForFunction(() => document.querySelector('#pdf-result-detail').textContent.includes('2 pages · pages 4-5'));
  console.log('✓ PDF pages rotate in place and a page range saves as its own PDF');

  // Shrinking a scanned PDF should recompress its embedded JPEG stream.
  await selectTool('compress');
  const scanBytes = readFileSync(`${ASSETS}/scan.pdf`).length;
  await page.locator('#compress-file').setInputFiles(`${ASSETS}/scan.pdf`);
  await page.locator('#compress-go').click();
  await page.locator('#compress-result').waitFor({ state: 'visible', timeout: 180_000 });
  const compressDetail = await page.locator('#compress-result-detail').innerText();
  if (!compressDetail.includes('smaller') || !compressDetail.includes('→')) {
    throw new Error(`Compression did not report a change: ${compressDetail}`);
  }
  const shrunkTo = Number((compressDetail.match(/→\s*([\d.]+)\s*KB/) ?? [])[1]);
  if (!Number.isFinite(shrunkTo) || shrunkTo > scanBytes / 1024 / 2) {
    throw new Error(`PDF barely shrank: ${compressDetail}`);
  }
  if ((await page.locator('#compress-result .share-button').count()) !== 1) {
    throw new Error('PDF result has no share button.');
  }
  console.log(`✓ scanned PDF shrank from ${Math.round(scanBytes / 1024)} KB to ${shrunkTo} KB`);

  await selectTool('video');
  await page.locator('#video-file').setInputFiles(`${ASSETS}/test.mp4`);
  // Force a tight budget so the smoke test exercises the encoder, not the fast path.
  await page.locator('#video-target').fill('1');
  const videoUpdates = new Set();
  const videoMonitor = (async () => {
    for (let i = 0; i < 600; i += 1) {
      videoUpdates.add(await page.locator('#video-status').innerText());
      await wait(25);
      if (await page.locator('#video-result').isVisible()) break;
    }
  })();

  const videoStart = Date.now();
  await page.locator('#video-go').click();
  await page.locator('#video-result').waitFor({ state: 'visible', timeout: 240_000 });
  await videoMonitor;
  if (videoUpdates.size < 3) throw new Error(`Video progress barely moved: ${[...videoUpdates].join(' | ')}`);
  console.log(`  video progress updates: ${videoUpdates.size}`);
  const videoDetail = await page.locator('#video-result-detail').innerText();
  console.log(`✓ video ready (${await page.locator('#video-result-size').innerText()}) in ${Date.now() - videoStart}ms · ${videoDetail}`);

  await page.locator('#video-go').click();
  await page.locator('#video-stop').click();
  await page.waitForFunction(() => document.querySelector('#video-status').textContent.includes('Stopped'));
  console.log('✓ a long video encode can be stopped');

  await page.locator('#audio-mp3').click();
  await page.locator('#audio-result').waitFor({ state: 'visible', timeout: 240_000 });
  const audioType = await page.locator('#audio-preview').evaluate(async (el) => {
    const response = await fetch(el.src);
    return (await response.blob()).type;
  });
  if (audioType !== 'audio/mpeg') throw new Error(`Audio extract had type ${audioType}`);
  const audioSaved = page.waitForEvent('download');
  await page.locator('#audio-download').click();
  if (!(await audioSaved).suggestedFilename().endsWith('.mp3')) {
    throw new Error('Extracted audio downloaded with the wrong name.');
  }
  console.log(`✓ audio extracted to MP3 (${await page.locator('#audio-result-size').innerText()})`);

  await page.locator('#audio-m4a').click();
  await page.waitForFunction(() => document.querySelector('#audio-result-detail').textContent.includes('M4A'), null, { timeout: 240_000 });
  const m4aType = await page.locator('#audio-preview').evaluate(async (el) => {
    const response = await fetch(el.src);
    return (await response.blob()).type;
  });
  if (m4aType !== 'audio/mp4') throw new Error(`M4A extract had type ${m4aType}`);
  const m4aSaved = page.waitForEvent('download');
  await page.locator('#audio-download').click();
  if (!(await m4aSaved).suggestedFilename().endsWith('.m4a')) {
    throw new Error('M4A downloaded with the wrong name.');
  }
  console.log(`✓ audio extracted to M4A (${await page.locator('#audio-result-size').innerText()})`);

  await page.locator('#audio-mp3').click();
  await page.locator('#video-stop').click();
  await page.waitForFunction(() => document.querySelector('#video-status').textContent.includes('Stopped'), null, { timeout: 30_000 });
  if (!(await page.locator('#audio-result').isHidden())) {
    throw new Error('Stopping audio extraction saved a file.');
  }
  console.log('✓ audio extraction can be stopped without saving a file');

  // A black stroke must replace pixels, not just sit on top of them.
  await selectTool('redact');
  await page.locator('#redact-file').setInputFiles(`${ASSETS}/test.jpg`);
  await page.locator('#redact-work').waitFor({ state: 'visible', timeout: 60_000 });
  await paintRedactStroke(page, 0.15, 0.25, 0.45, 0.35);
  if ((await page.locator('.redact-mark').count()) !== 1) throw new Error('Brush stroke was not added.');

  // The ✕ on a mark must remove that exact stroke.
  await page.locator('.redact-mark .mark-x').click();
  if ((await page.locator('.redact-mark').count()) !== 0) {
    throw new Error('Tapping ✕ did not remove the mark.');
  }
  console.log('✓ tapping ✕ removes a mark');

  await paintRedactStroke(page, 0.15, 0.25, 0.45, 0.35);
  await page.locator('#redact-go').click();
  await page.locator('#redact-result').waitFor({ state: 'visible', timeout: 60_000 });
  const blackPixel = await pixelAt(page, '#redact-preview', 0.3, 0.3);
  if (blackPixel.slice(0, 3).some((value) => value > 3)) {
    throw new Error(`Black marker left pixels behind: ${blackPixel}`);
  }
  const redactSaved = page.waitForEvent('download');
  await page.locator('#redact-download').click();
  if (!(await redactSaved).suggestedFilename().endsWith('.png')) {
    throw new Error('Redacted image downloaded with the wrong extension.');
  }
  console.log('✓ black marker permanently removes pixels from a screenshot');

  // Brush size must change the painted width.
  await page.locator('#redact-brush .chip[data-size="small"]').click();
  await paintRedactStroke(page, 0.15, 0.55, 0.45, 0.55);
  await page.locator('#redact-brush .chip[data-size="large"]').click();
  await paintRedactStroke(page, 0.55, 0.55, 0.9, 0.55);
  const strokeWidths = await page.locator('#redact-overlay path').evaluateAll((paths) =>
    paths.map((path) => Number(path.getAttribute('stroke-width'))));
  if (!(strokeWidths[1] < strokeWidths[2])) {
    throw new Error(`Brush sizes did not change the stroke width: ${strokeWidths}`);
  }
  console.log('✓ small and large brushes paint different widths');

  // Blur changes pixels without turning them into a black rectangle.
  await page.locator('#redact-brush .chip[data-size="medium"]').click();
  await page.locator('#redact-clear').click();
  await page.locator('#redact-modes .chip[data-mode="blur"]').click();
  await paintRedactStroke(page, 0.55, 0.12, 0.9, 0.38);
  const beforeBlur = await pixelAt(page, '#redact-image', 0.7, 0.23);
  await page.locator('#redact-modes .chip[data-mode="black"]').click();
  await paintRedactStroke(page, 0.15, 0.55, 0.45, 0.55);
  await page.locator('#redact-go').click();
  await page.waitForFunction(() => document.querySelector('#redact-result-detail').textContent.includes('2 strokes'), null, { timeout: 60_000 });
  const afterBlur = await pixelAt(page, '#redact-preview', 0.7, 0.23);
  if (afterBlur.slice(0, 3).every((value, i) => value === beforeBlur[i])) {
    throw new Error('Blur did not change the pixels under the stroke.');
  }
  if (afterBlur.slice(0, 3).every((value) => value === 0)) {
    throw new Error('Blur turned the area into a black stroke.');
  }
  const blurOutside = await pixelAt(page, '#redact-preview', 0.7, 0.3);
  const blurOutsideOriginal = await pixelAt(page, '#redact-image', 0.7, 0.3);
  if (blurOutside.slice(0, 3).some((value, i) => Math.abs(value - blurOutsideOriginal[i]) > 2)) {
    throw new Error(`Blur painted outside the stroke: ${blurOutside} vs ${blurOutsideOriginal}`);
  }
  console.log('✓ blur hides an area without flattening it or darkening its surroundings');

  // The Shapes tool must draw rectangles, and each one must still be deletable.
  await page.locator('#redact-tools .chip[data-tool="shape"]').click();
  if (!(await page.locator('#redact-brush').isHidden())) {
    throw new Error('Brush sizes should be hidden while Shapes is selected.');
  }
  await page.locator('#redact-clear').click();
  await page.locator('#redact-modes .chip[data-mode="black"]').click();
  await paintRedactStroke(page, 0.2, 0.2, 0.6, 0.5);
  if ((await page.locator('.redact-mark').count()) !== 1 ||
      (await page.locator('#redact-overlay rect').count()) !== 1) {
    throw new Error('Shapes did not draw a rectangle mark.');
  }
  await page.locator('.redact-mark .mark-x').click();
  if ((await page.locator('.redact-mark').count()) !== 0) {
    throw new Error('Tapping ✕ did not remove a shape mark.');
  }
  await paintRedactStroke(page, 0.2, 0.2, 0.6, 0.5);
  await page.locator('#redact-go').click();
  await page.waitForFunction(() => document.querySelector('#redact-result-detail').textContent.includes('1 stroke'), null, { timeout: 60_000 });
  const shapeInside = await pixelAt(page, '#redact-preview', 0.4, 0.35);
  if (shapeInside.slice(0, 3).some((value) => value > 3)) {
    throw new Error(`Shapes did not black out the rectangle: ${shapeInside}`);
  }
  console.log('✓ shapes tool draws a rectangle that ✕ can remove');

  // Blurred rectangles must not darken the pixels around them either.
  await page.locator('#redact-modes .chip[data-mode="blur"]').click();
  await page.locator('#redact-clear').click();
  await paintRedactStroke(page, 0.2, 0.2, 0.6, 0.5);
  await page.locator('#redact-modes .chip[data-mode="black"]').click();
  await paintRedactStroke(page, 0.7, 0.7, 0.85, 0.85);
  await page.locator('#redact-go').click();
  await page.waitForFunction(() => document.querySelector('#redact-result-detail').textContent.includes('2 strokes'), null, { timeout: 60_000 });
  const shapeBlurOutside = await pixelAt(page, '#redact-preview', 0.7, 0.35);
  const shapeBlurOriginal = await pixelAt(page, '#redact-image', 0.7, 0.35);
  if (shapeBlurOutside.slice(0, 3).some((value, i) => Math.abs(value - shapeBlurOriginal[i]) > 2)) {
    throw new Error(`Blur shape painted outside the rectangle: ${shapeBlurOutside} vs ${shapeBlurOriginal}`);
  }
  console.log('✓ a blurred rectangle leaves its surroundings untouched');

  // PDF pages are rendered locally, and the result is a real PDF with the page flattened.
  await page.locator('#redact-tools .chip[data-tool="brush"]').click();
  await page.locator('#redact-brush .chip[data-size="medium"]').click();
  await page.locator('#redact-file').setInputFiles(`${ASSETS}/multipage.pdf`);
  await page.waitForFunction(() => !document.querySelector('#redact-pdf-chip').hidden, null, { timeout: 120_000 });
  if ((await page.locator('#redact-page option').count()) !== 3) {
    throw new Error('The PDF page picker did not list every page.');
  }
  await page.locator('#redact-modes .chip[data-mode="black"]').click();
  await paintRedactStroke(page, 0.25, 0.35, 0.55, 0.45);
  await page.locator('#redact-formats .chip[data-format="pdf"]').click();
  await page.locator('#redact-go').click();
  await page.waitForFunction(() => document.querySelector('#redact-result-detail').textContent.includes('PDF'), null, { timeout: 120_000 });
  const pdfHidden = await pixelAt(page, '#redact-preview', 0.4, 0.4);
  if (pdfHidden.slice(0, 3).some((value) => value > 3)) {
    throw new Error(`PDF page was not redacted: ${pdfHidden}`);
  }
  const pdfSaved = page.waitForEvent('download');
  await page.locator('#redact-download').click();
  if (!(await pdfSaved).suggestedFilename().endsWith('.pdf')) {
    throw new Error('Redacted PDF downloaded with the wrong extension.');
  }
  console.log('✓ a PDF page is redacted locally and saved as a PDF');

  // Force the Wasm fallback to make sure it still works.
  await page.goto(`${ORIGIN}/?forceWasm`, { waitUntil: 'networkidle' });
  await selectTool('video');
  await page.locator('#video-file').setInputFiles(`${ASSETS}/test.mp4`);
  await page.locator('#video-target').fill('1');
  await page.locator('#video-go').click();
  await page.locator('#video-result').waitFor({ state: 'visible', timeout: 240_000 });
  const fallbackDetail = await page.locator('#video-result-detail').innerText();
  if (!fallbackDetail.includes('Wasm mode')) throw new Error(`Fallback not used: ${fallbackDetail}`);
  console.log(`✓ Wasm fallback works · ${fallbackDetail}`);

  // Size and country settings are remembered on this device only.
  await selectTool('photo');
  await page.locator('#photo-target').fill('77');
  await selectTool('passport');
  await page.locator('#passport-presets .chip[data-preset="schengen"]').click();
  await selectTool('compress');
  await page.locator('#compress-presets .chip[data-kb="40"]').click();
  await page.reload({ waitUntil: 'networkidle' });
  const remembered = await page.evaluate(() => ({
    photo: document.querySelector('#photo-target').value,
    passport: document.querySelector('#passport-presets .chip.is-active')?.textContent.trim(),
    compress: document.querySelector('#compress-presets .chip.is-active')?.textContent.trim(),
  }));
  if (remembered.photo !== '77' || !remembered.passport?.includes('35×45') || !remembered.compress?.includes('40 KB')) {
    throw new Error(`Settings were not remembered: ${JSON.stringify(remembered)}`);
  }
  console.log('✓ size and country settings survive a reload');

  // The OS share sheet POSTs files to the service worker, which parks them for the page.
  const sharePost = await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 120;
    canvas.getContext('2d').fillRect(0, 0, 120, 120);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const form = new FormData();
    form.append('files', new File([blob], 'shared.png', { type: 'image/png' }), 'shared.png');
    return (await fetch('/', { method: 'POST', body: form })).ok;
  });
  if (!sharePost) throw new Error('Share-target POST failed.');
  await page.goto(`${ORIGIN}/?shared=1`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelector('#photo-file-name').textContent.includes('shared.png'));
  const shareTarget = await page.evaluate(async () => (await (await fetch('/manifest.webmanifest')).json()).share_target);
  if (shareTarget?.method !== 'POST') throw new Error('Web Share Target is missing from the manifest.');
  console.log('✓ OS share sheet hands files to the right tool');

  if (errors.length > 0) throw new Error(`Browser errors: ${errors.join(' | ')}`);
  console.log('✓ no browser errors');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.kill('SIGTERM');
}
