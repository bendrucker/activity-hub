// Photos archived before downloads recorded their dimensions carry none, so
// the site cannot reserve their space. This walk measures each one from its
// own bytes, writes the size into its R2 metadata, and enqueues publish for
// the activity, whose fingerprint then moves because the listing now returns
// the size.

import { imageSize, sizeMetadata, type PhotoSize } from "../photo";
import { enqueueTransform } from "./enqueue";
import { activityRows, archivedPhotos } from "./publish";

// Applying a page reads and rewrites every unmeasured photo whole, one at a
// time, so a page stays small enough to finish inside a request's memory and
// subrequest limits.
export const PHOTO_SIZES_PAGE = 25;

// A dry run measures from the head of each file. A JPEG's frame header follows
// its EXIF block, which is capped at 64 KiB, so this reaches it with room to
// spare. Anything that needs more is measured from the whole file.
const HEAD_BYTES = 256 * 1024;

export interface PhotoSizesOptions {
  cursor?: string;
  limit?: number;
  apply?: boolean;
}

export interface PhotoSizesPage {
  applied: boolean;
  activities: number;
  photos: number;
  // Already carried a size in its metadata.
  sized: number;
  // Measured on this page, and written back when applied.
  measured: number;
  // Not a JPEG or PNG, such as a video, so it stays without a size.
  unmeasurable: string[];
  // Listed by the registry but gone from the bucket.
  missing: string[];
  // Activities enqueued for publish, only when applied.
  republished: number;
  failures: { key: string; error: string }[];
  // Null once the page comes back short, which means the walk has reached the
  // end.
  nextCursor: string | null;
}

export async function backfillPhotoSizes(
  env: Env,
  options: PhotoSizesOptions = {},
): Promise<PhotoSizesPage> {
  const limit = options.limit ?? PHOTO_SIZES_PAGE;
  const apply = options.apply ?? false;
  const activityIds = await photographedActivities(env.REGISTRY, options.cursor ?? "", limit);
  const registries = await activityRows(env.REGISTRY, activityIds);

  const page: PhotoSizesPage = {
    applied: apply,
    activities: activityIds.length,
    photos: 0,
    sized: 0,
    measured: 0,
    unmeasurable: [],
    missing: [],
    republished: 0,
    failures: [],
    nextCursor: activityIds.length < limit ? null : (activityIds.at(-1) ?? null),
  };

  // Listings carry only keys and metadata, so every activity's goes out at once.
  const listed = await Promise.all(
    activityIds.map(async (activityId) => {
      const registry = registries.get(activityId);
      return {
        activityId,
        photos: registry === undefined ? [] : await archivedPhotos(env.RAW, registry.sources),
      };
    }),
  );

  const republish: string[] = [];
  for (const { activityId, photos } of listed) {
    let changed = false;
    for (const photo of photos) {
      page.photos += 1;
      if (photo.width !== undefined && photo.height !== undefined) {
        page.sized += 1;
        continue;
      }
      try {
        // One photo at a time keeps a page to one file in memory, which is
        // what lets a page hold a few dozen multi-megabyte originals.
        // oxlint-disable-next-line no-await-in-loop
        const outcome = await measure(env.RAW, photo.key, apply); // ast-grep-ignore: await-in-for-of
        if (outcome === "missing") {
          page.missing.push(photo.key);
        } else if (outcome === undefined) {
          page.unmeasurable.push(photo.key);
        } else {
          page.measured += 1;
          changed = true;
        }
      } catch (error) {
        page.failures.push({ key: photo.key, error: String(error) });
      }
    }
    if (apply && changed) {
      republish.push(activityId);
    }
  }

  page.republished = await enqueueTransform(
    env.TRANSFORM_QUEUE,
    republish.map((activityId) => ({ activityId, stage: "publish" as const })),
  );
  return page;
}

// R2 cannot change an object's metadata in place, so applying rewrites the
// object with its own bytes, headers and metadata plus the size.
async function measure(
  bucket: R2Bucket,
  key: string,
  apply: boolean,
): Promise<PhotoSize | undefined | "missing"> {
  if (!apply) {
    const head = await bucket.get(key, { range: { offset: 0, length: HEAD_BYTES } });
    if (head === null) {
      return "missing";
    }
    const size = imageSize(new Uint8Array(await head.arrayBuffer()));
    if (size !== undefined || head.size <= HEAD_BYTES) {
      return size;
    }
  }

  const object = await bucket.get(key);
  if (object === null) {
    return "missing";
  }
  const bytes = new Uint8Array(await object.arrayBuffer());
  const size = imageSize(bytes);
  if (size !== undefined && apply) {
    await bucket.put(key, bytes, {
      httpMetadata: object.httpMetadata,
      customMetadata: { ...object.customMetadata, ...sizeMetadata(size) },
    });
  }
  return size;
}

// Activities with at least one photo entry on a live source, in id order so a
// cursor can resume the walk.
async function photographedActivities(
  db: D1Database,
  cursor: string,
  limit: number,
): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT activity_id
       FROM activity_sources
       WHERE deleted_at IS NULL
         AND activity_id > ?1
         AND EXISTS (
           SELECT 1 FROM json_each(activity_sources.raw_keys) AS entry
           WHERE entry.key = 'photos' OR entry.key LIKE 'photos/%'
         )
       ORDER BY activity_id
       LIMIT ?2`,
    )
    .bind(cursor, limit)
    .all<{ activity_id: string }>();
  return results.map((row) => row.activity_id);
}
