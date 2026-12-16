import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { jpeg, png } from "../../test/images";
import { stubQueue, type QueueStub } from "../../test/queue-stub";
import { SECRETS } from "../../test/secrets";
import type { TransformMessage } from "./consume";
import { backfillPhotoSizes } from "./photo-sizes";
import { activityRows, archivedPhotos } from "./publish";

const OLD = "2026-01-01T00:00:00.000Z";

let queue: QueueStub<TransformMessage>;
let testEnv: Env;

beforeEach(async () => {
  queue = stubQueue<TransformMessage>();
  testEnv = { ...env, ...SECRETS, TRANSFORM_QUEUE: queue };
  await env.REGISTRY.batch([
    env.REGISTRY.prepare("DELETE FROM derived"),
    env.REGISTRY.prepare("DELETE FROM activity_sources"),
    env.REGISTRY.prepare("DELETE FROM activities"),
  ]);
  const listed = await env.RAW.list({ prefix: "raw/" });
  await Promise.all(listed.objects.map((object) => env.RAW.delete(object.key)));
});

async function seed(
  activityId: string,
  rawKeys: Record<string, string>,
  deleted = false,
): Promise<void> {
  await env.REGISTRY.batch([
    env.REGISTRY.prepare(
      `INSERT INTO activities (activity_id, name, started_at, timezone, sport, duration_s, created_at, updated_at)
       VALUES (?1, NULL, '2026-01-01T14:00:00.000Z', 'America/Los_Angeles', 'ride', 3600, ?2, ?2)`,
    ).bind(activityId, OLD),
    env.REGISTRY.prepare(
      `INSERT INTO activity_sources (source, source_id, activity_id, raw_keys, created_at, updated_at, deleted_at)
       VALUES ('strava', ?1, ?1, ?2, ?3, ?3, ?4)`,
    ).bind(activityId, JSON.stringify(rawKeys), OLD, deleted ? OLD : null),
  ]);
}

const WEBHOOK = "raw/strava/activities/1/photos/";
const IMPORT = "raw/strava/2/photos/";

async function seedBoth(): Promise<void> {
  await seed("1", { photos: WEBHOOK });
  await seed("2", { [`photos/a.jpg`]: `${IMPORT}a.jpg`, [`photos/clip.mp4`]: `${IMPORT}clip.mp4` });
  await env.RAW.put(`${WEBHOOK}sized.jpg`, jpeg(1200, 800), {
    customMetadata: { width: "1200", height: "800" },
  });
  await env.RAW.put(`${WEBHOOK}rotated.jpg`, jpeg(4032, 3024, { orientation: 6 }), {
    httpMetadata: { contentType: "image/jpeg" },
    customMetadata: { source: "strava" },
  });
  await env.RAW.put(`${IMPORT}a.jpg`, png(640, 480));
  await env.RAW.put(`${IMPORT}clip.mp4`, new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70]));
}

describe("backfillPhotoSizes", () => {
  it("reports what a page would measure without writing", async () => {
    await seedBoth();

    const page = await backfillPhotoSizes(testEnv);

    expect(page).toEqual({
      applied: false,
      activities: 2,
      photos: 4,
      sized: 1,
      measured: 2,
      unmeasurable: [`${IMPORT}clip.mp4`],
      missing: [],
      republished: 0,
      failures: [],
      nextCursor: null,
    });
    expect((await env.RAW.head(`${WEBHOOK}rotated.jpg`))?.customMetadata).toEqual({
      source: "strava",
    });
    expect(queue.messages).toEqual([]);
  });

  it("writes the sizes and enqueues publish for the activities that changed", async () => {
    await seedBoth();
    await seed("3", { photos: "raw/strava/activities/3/photos/" });
    await env.RAW.put("raw/strava/activities/3/photos/done.jpg", jpeg(10, 10), {
      customMetadata: { width: "10", height: "10" },
    });

    const page = await backfillPhotoSizes(testEnv, { apply: true });

    expect(page).toMatchObject({ applied: true, activities: 3, measured: 2, republished: 2 });
    const rotated = await env.RAW.get(`${WEBHOOK}rotated.jpg`);
    expect(rotated?.customMetadata).toEqual({ source: "strava", width: "3024", height: "4032" });
    expect(rotated?.httpMetadata?.contentType).toBe("image/jpeg");
    expect(new Uint8Array((await rotated?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(
      jpeg(4032, 3024, { orientation: 6 }),
    );
    expect(queue.messages).toEqual([
      { activityId: "1", stage: "publish" },
      { activityId: "2", stage: "publish" },
    ]);
  });

  it("hands publish the sizes it wrote, including an imported photo's", async () => {
    await seedBoth();
    await backfillPhotoSizes(testEnv, { apply: true });

    const registries = await activityRows(env.REGISTRY, ["1", "2"]);
    const photos = await Promise.all(
      ["1", "2"].map(async (id) => archivedPhotos(env.RAW, registries.get(id)?.sources ?? [])),
    );
    expect(photos).toEqual([
      [
        { key: `${WEBHOOK}rotated.jpg`, width: 3024, height: 4032 },
        { key: `${WEBHOOK}sized.jpg`, width: 1200, height: 800 },
      ],
      [{ key: `${IMPORT}a.jpg`, width: 640, height: 480 }, { key: `${IMPORT}clip.mp4` }],
    ]);
  });

  it("does not enqueue an activity whose photos were already sized", async () => {
    await seedBoth();
    await backfillPhotoSizes(testEnv, { apply: true });
    queue.messages.length = 0;

    const page = await backfillPhotoSizes(testEnv, { apply: true });

    expect(page).toMatchObject({ sized: 3, measured: 0, republished: 0 });
    expect(queue.messages).toEqual([]);
  });

  it("reports a photo the registry names but the bucket lacks", async () => {
    await seed("2", { "photos/gone.jpg": `${IMPORT}gone.jpg` });

    const page = await backfillPhotoSizes(testEnv, { apply: true });

    expect(page).toMatchObject({ missing: [`${IMPORT}gone.jpg`], republished: 0 });
  });

  it("pages by activity id and skips deleted sources", async () => {
    await seed("1", { photos: WEBHOOK });
    await seed("2", { photos: "raw/strava/activities/2/photos/" });
    await seed("3", { photos: "raw/strava/activities/3/photos/" }, true);
    await seed("4", {});

    const first = await backfillPhotoSizes(testEnv, { limit: 1 });
    expect(first).toMatchObject({ activities: 1, nextCursor: "1" });

    const second = await backfillPhotoSizes(testEnv, { limit: 1, cursor: "1" });
    expect(second).toMatchObject({ activities: 1, nextCursor: "2" });

    const last = await backfillPhotoSizes(testEnv, { limit: 1, cursor: "2" });
    expect(last).toMatchObject({ activities: 0, nextCursor: null });
  });
});
