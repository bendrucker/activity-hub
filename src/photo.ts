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
