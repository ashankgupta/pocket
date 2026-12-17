import { encode as encodeJpeg } from '@jsquash/jpeg';
import {
  degrees,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  rgb,
} from 'pdf-lib';
import { bitmapToImageData, imageDataToBlob } from '../lib/imageCore';
import type { PdfPage } from '../lib/pdfEngine';

type Sheet = {
  blob: Blob;
  mmWidth: number;
  mmHeight: number;
  columns: number;
  rows: number;
};
type Compress = { blob: Blob; targetPerPage: number };
type Replace = { blob: Blob; pageIndex: number; image: Blob };
type Request = {
  id: number;
  pages?: PdfPage[];
  sheet?: Sheet;
  compress?: Compress;
  inspect?: Blob;
  replace?: Replace;
};

function normalizeRotation(value: number): number {
  return ((value % 360) + 360) % 360;
}

async function makeDocument(pages: PdfPage[], id: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  // One parsed source per uploaded PDF, so a 10-page file is read only once.
  const sources = new Map<Blob, PDFDocument>();

  for (let i = 0; i < pages.length; i += 1) {
    const item = pages[i];

    if (item.pdfPage !== undefined) {
      let source = sources.get(item.blob);
      if (!source) {
        source = await PDFDocument.load(new Uint8Array(await item.blob.arrayBuffer()), {
          ignoreEncryption: true,
        });
        sources.set(item.blob, source);
      }
      const [copied] = await doc.copyPages(source, [item.pdfPage]);
      const extra = normalizeRotation(item.rotation ?? 0);
      if (extra !== 0) {
        copied.setRotation(degrees(normalizeRotation(copied.getRotation().angle + extra)));
      }
      doc.addPage(copied);
    } else {
      let source = item.blob;
      if (source.type !== 'image/jpeg' && source.type !== 'image/png') {
        const pixels = await bitmapToImageData(source);
        source = await imageDataToBlob(pixels, 92);
      }

      const bytes = new Uint8Array(await source.arrayBuffer());
      const image = source.type === 'image/png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
      const page = doc.addPage([image.width, image.height]);
      page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
      const extra = normalizeRotation(item.rotation ?? 0);
      if (extra !== 0) page.setRotation(degrees(extra));
    }

    self.postMessage({ id, type: 'progress', message: `Added page ${i + 1} of ${pages.length}` });
  }

  return doc.save();
}

async function makeSheet(sheet: Sheet, id: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  // A4 in points. The images are placed at their true physical size, so a
  // print at 100% gives correctly sized ID photos.
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const page = doc.addPage([pageWidth, pageHeight]);
  const bytes = new Uint8Array(await sheet.blob.arrayBuffer());
  const image = await doc.embedJpg(bytes);

  const ptWidth = (sheet.mmWidth * 72) / 25.4;
  const ptHeight = (sheet.mmHeight * 72) / 25.4;
  const gap = 12;
  const totalWidth = sheet.columns * ptWidth + (sheet.columns - 1) * gap;
  const totalHeight = sheet.rows * ptHeight + (sheet.rows - 1) * gap;
  const startX = (pageWidth - totalWidth) / 2;
  const top = (pageHeight + totalHeight) / 2;

  for (let row = 0; row < sheet.rows; row += 1) {
    for (let column = 0; column < sheet.columns; column += 1) {
      const x = startX + column * (ptWidth + gap);
      const y = top - (row + 1) * ptHeight - row * gap;
      page.drawImage(image, { x, y, width: ptWidth, height: ptHeight });
      page.drawRectangle({
        x,
        y,
        width: ptWidth,
        height: ptHeight,
        borderColor: rgb(0.72, 0.72, 0.72),
        borderWidth: 0.5,
      });
    }
  }

  self.postMessage({ id, type: 'progress', message: 'Laid out the print sheet' });
  return doc.save();
}

const QUALITIES = [82, 70, 58, 46, 36];

/**
 * Scanned PDFs usually store each page's image as a DCTDecode (JPEG) stream.
 * Recompress those streams with MozJPEG and leave everything else untouched.
 */
async function compressPdf(compress: Compress, id: number): Promise<Uint8Array> {
  const source = new Uint8Array(await compress.blob.arrayBuffer());
  const doc = await PDFDocument.load(source, { ignoreEncryption: true });
  const pages = doc.getPages();
  let recompressed = 0;

  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const resources = pages[pageIndex].node.Resources();
    const xObjects = resources?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    if (!xObjects) continue;

    const streams: { ref: PDFRef; stream: PDFRawStream }[] = [];
    for (const [, value] of xObjects.entries()) {
      const object = doc.context.lookup(value);
      if (!(object instanceof PDFRawStream)) continue;
      const filter = object.dict.lookup(PDFName.of('Filter'));
      if (!(filter instanceof PDFName) || filter.decodeText() !== 'DCTDecode') continue;
      streams.push({ ref: value as PDFRef, stream: object });
    }
    if (streams.length === 0) continue;

    const budget = Math.max(8_000, Math.floor(compress.targetPerPage / streams.length));
    for (const { ref, stream } of streams) {
      try {
        const original = stream.contents;
        const bitmap = await createImageBitmap(new Blob([original as BlobPart], { type: 'image/jpeg' }));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          bitmap.close();
          continue;
        }
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);

        let best: Uint8Array | null = null;
        for (const quality of QUALITIES) {
          const encoded = await encodeJpeg(pixels, {
            quality,
            optimize_coding: true,
            progressive: false,
          });
          const bytes = new Uint8Array(encoded);
          if (!best || bytes.byteLength < best.byteLength) best = bytes;
          if (bytes.byteLength <= budget) break;
        }

        if (!best || best.byteLength >= original.byteLength) continue;
        const dict = stream.dict;
        dict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'));
        dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceRGB'));
        dict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8));
        dict.set(PDFName.of('Length'), PDFNumber.of(best.byteLength));
        doc.context.assign(ref, PDFRawStream.of(dict, best));
        recompressed += 1;
      } catch {
        // An unusual image stream: leave it as it was.
      }
    }

    self.postMessage({ id, type: 'progress', message: `Compressed page ${pageIndex + 1} of ${pages.length}` });
  }

  if (recompressed === 0) {
    throw new Error('This PDF has no photos I can shrink. It may already be compressed.');
  }
  return doc.save({ useObjectStreams: true });
}

/** Replace one page with a flattened image. The original page content is gone. */
async function replacePdfPage(replace: Replace, id: number): Promise<Uint8Array> {
  const source = await PDFDocument.load(new Uint8Array(await replace.blob.arrayBuffer()), {
    ignoreEncryption: true,
  });
  const out = await PDFDocument.create();
  const count = source.getPageCount();
  if (replace.pageIndex < 0 || replace.pageIndex >= count) {
    throw new Error('That page is not in this PDF.');
  }
  const image = await out.embedPng(new Uint8Array(await replace.image.arrayBuffer()));
  self.postMessage({ id, type: 'progress', message: 'Rebuilding the PDF…' });

  for (let i = 0; i < count; i += 1) {
    if (i === replace.pageIndex) {
      const original = source.getPage(i);
      const { width, height } = original.getSize();
      const page = out.addPage([width, height]);
      page.drawImage(image, { x: 0, y: 0, width, height });
    } else {
      const [copied] = await out.copyPages(source, [i]);
      out.addPage(copied);
    }
  }
  return out.save();
}

self.onmessage = async (event: MessageEvent<Request>) => {
  const { id, pages, sheet, compress, inspect, replace } = event.data;
  try {
    if (inspect) {
      const doc = await PDFDocument.load(new Uint8Array(await inspect.arrayBuffer()), {
        ignoreEncryption: true,
      });
      self.postMessage({ id, type: 'count', count: doc.getPageCount() });
      return;
    }

    const bytes = replace
      ? await replacePdfPage(replace, id)
      : sheet
        ? await makeSheet(sheet, id)
        : compress
          ? await compressPdf(compress, id)
          : await makeDocument(pages ?? [], id);
    self.postMessage({
      id,
      type: 'result',
      blob: new Blob([bytes as BlobPart], { type: 'application/pdf' }),
    });
  } catch (error) {
    self.postMessage({
      id,
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
