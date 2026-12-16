// A photo's pixel dimensions travel with its bytes as R2 custom metadata, so
// publish learns them from the listing it already makes rather than from
// Strava or the image itself.

export interface PhotoSize {
  width: number;
  height: number;
}

function isDimension(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0;
}

function pair(width: unknown, height: unknown): PhotoSize | undefined {
  return isDimension(width) && isDimension(height) ? { width, height } : undefined;
}

// Strava's `sizes` entries are `[width, height]`. Anything else, including a
// missing entry, is treated as unknown rather than guessed at.
export function sizeFromStrava(size: unknown): PhotoSize | undefined {
  return Array.isArray(size) && size.length === 2 ? pair(size[0], size[1]) : undefined;
}

export function sizeMetadata(size: PhotoSize): Record<string, string> {
  return { width: String(size.width), height: String(size.height) };
}

export function sizeFromMetadata(
  metadata: Record<string, string> | undefined,
): PhotoSize | undefined {
  if (metadata?.width === undefined || metadata.height === undefined) {
    return undefined;
  }
  return pair(Number(metadata.width), Number(metadata.height));
}

// Photos archived before their dimensions were recorded are measured from
// their own bytes. Strava serves JPEG and the bulk export can add PNG; any
// other file under a photos prefix (a video, a HEIC) stays unmeasured.
export function imageSize(bytes: Uint8Array): PhotoSize | undefined {
  return jpegSize(bytes) ?? pngSize(bytes);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// IHDR is always the first chunk, so width and height sit at fixed offsets.
function pngSize(bytes: Uint8Array): PhotoSize | undefined {
  if (bytes.length < 24 || !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return pair(view.getUint32(16), view.getUint32(20));
}

// Walks the marker segments up to the frame header. A browser displays a JPEG
// rotated by its EXIF orientation, so orientations 5 to 8, which turn the
// image a quarter, swap the stored width and height.
function jpegSize(bytes: Uint8Array): PhotoSize | undefined {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let orientation = 1;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      return undefined;
    }
    const marker = bytes[offset + 1] ?? 0;
    // Fill bytes pad between segments.
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    // Standalone markers carry no length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    // Start of scan: the frame header, if any, came before it.
    if (marker === 0xda || marker === 0xd9) {
      return undefined;
    }
    const length = view.getUint16(offset + 2);
    const segment = offset + 4;
    if (isFrameHeader(marker)) {
      if (segment + 5 > bytes.length) {
        return undefined;
      }
      const height = view.getUint16(segment + 1);
      const width = view.getUint16(segment + 3);
      return orientation >= 5 && orientation <= 8 ? pair(height, width) : pair(width, height);
    }
    if (marker === 0xe1) {
      orientation = exifOrientation(view, segment, segment + length - 2) ?? orientation;
    }
    offset = segment + length - 2;
  }
  return undefined;
}

// SOF0 to SOF15, less DHT (C4), JPG (C8) and DAC (CC), which share the range.
function isFrameHeader(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
const ORIENTATION_TAG = 0x0112;

// The orientation tag lives in IFD0 of the TIFF structure that follows the
// `Exif\0\0` header. Every read is bounded by the segment, since a truncated
// or hostile APP1 is just a photo with no orientation.
function exifOrientation(view: DataView, start: number, end: number): number | undefined {
  const limit = Math.min(end, view.byteLength);
  if (start + 14 > limit) {
    return undefined;
  }
  if (!EXIF_HEADER.every((byte, index) => view.getUint8(start + index) === byte)) {
    return undefined;
  }
  const tiff = start + EXIF_HEADER.length;
  const order = view.getUint16(tiff);
  if (order !== 0x4949 && order !== 0x4d4d) {
    return undefined;
  }
  const little = order === 0x4949;
  const ifd = tiff + view.getUint32(tiff + 4, little);
  if (ifd + 2 > limit) {
    return undefined;
  }
  const entries = view.getUint16(ifd, little);
  for (let index = 0; index < entries; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > limit) {
      return undefined;
    }
    if (view.getUint16(entry, little) === ORIENTATION_TAG) {
      return view.getUint16(entry + 8, little);
    }
  }
  return undefined;
}
