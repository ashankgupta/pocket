/**
 * Tiny metadata sniffers. We only need to know whether a file carries metadata
 * at all — if it does, we re-encode through a clean canvas/encoder path so the
 * output cannot contain location, camera serial numbers or software tags.
 */

function matches(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/** JPEG APP1 (Exif/XMP), APP13 (IPTC) and COM segments all carry user data. */
export function hasJpegMetadata(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;

  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return false;
    let marker = bytes[offset + 1];
    while (marker === 0xff && offset + 2 < bytes.length) {
      offset += 1;
      marker = bytes[offset + 1];
    }
    // SOS / EOI: pixel data starts here, so no more metadata segments.
    if (marker === 0xda || marker === 0xd9) return false;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }

    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2 || offset + 2 + length > bytes.length) return false;
    const start = offset + 4;

    if (marker === 0xe1) {
      if (matches(bytes, start, 'Exif\0\0')) return true;
      if (matches(bytes, start, 'http://ns.adobe.com/xap/1.0/\0')) return true;
    } else if (marker === 0xed) {
      if (matches(bytes, start, 'Photoshop 3.0')) return true;
    } else if (marker === 0xfe) {
      return true;
    }

    offset += 2 + length;
  }
  return false;
}

function u32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>>
    0
  );
}

function moovHasMetadata(box: Uint8Array): boolean {
  for (let i = 0; i + 4 <= box.length; i += 1) {
    if (
      matches(box, i, 'udta') ||
      matches(box, i, '@lst') ||
      matches(box, i, '\xa9xyz') ||
      matches(box, i, '\xa9GPS') ||
      matches(box, i, '\xa9DAY')
    ) {
      return true;
    }
  }
  return false;
}

/** MP4/MOV user-data and location boxes live inside `moov`. */
export function hasMp4Metadata(bytes: Uint8Array): boolean {
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    let size = u32(bytes, offset);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    let header = 8;

    if (size === 1) {
      if (offset + 16 > bytes.length) break;
      size = u32(bytes, offset + 12);
      header = 16;
    } else if (size === 0) {
      size = bytes.length - offset;
    }
    if (size < header || offset + size > bytes.length) break;

    if (type === 'moov') return moovHasMetadata(bytes.subarray(offset, offset + size));
    offset += size;
  }
  return false;
}
