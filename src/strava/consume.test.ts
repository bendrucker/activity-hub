import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearTokens } from "../../test/broker";
import { stubFetch, type FetchStub } from "../../test/fetch-stub";
import { SECRETS } from "../../test/secrets";
import {
  RateLimitedError,
  type StravaIngestMessage,
  type StravaPhotosMessage,
  type StravaRefreshMessage,
} from "../ingest";
import { tokenBroker } from "../tokens/broker";
import { StravaClient } from "./client";
import { consumeStravaEvent } from "./consume";

const testEnv: Env = { ...env, ...SECRETS };

const ACTIVITY_ID = 42;

const DETAIL_JSON = JSON.stringify({
  id: ACTIVITY_ID,
  athlete: { id: Number(testEnv.STRAVA_ATHLETE_ID) },
  name: "Morning Gravel",
  sport_type: "GravelRide",
  start_date: "2026-07-01T14:00:00Z",
  elapsed_time: 3600,
  timezone: "(GMT-08:00) America/Los_Angeles",
});

const STREAMS_JSON = JSON.stringify({
  time: { data: [0, 1, 2] },
  distance: { data: [0, 1.2, 2.4] },
});

const PHOTOS_JSON = JSON.stringify([
  {
    unique_id: "photo-1",
    urls: {
      "100": "https://cdn.example/100.jpg",
      "5000": "https://cdn.example/5000.jpg",
    },
    sizes: {
      "100": [100, 75],
      "5000": [4032, 3024],
    },
  },
]);

const TWO_PHOTOS_JSON = JSON.stringify([
  {
    unique_id: "photo-1",
    urls: { "5000": "https://cdn.example/photo-1-5000.jpg" },
  },
  {
    unique_id: "photo-2",
    urls: { "5000": "https://cdn.example/photo-2-5000.jpg" },
  },
]);

const REFRESH_MESSAGE: StravaRefreshMessage = {
  source: "strava",
  kind: "refresh",
  objectId: ACTIVITY_ID,
};

const PHOTOS_MESSAGE: StravaPhotosMessage = {
  source: "strava",
  kind: "photos",
  objectId: ACTIVITY_ID,
};

function message(overrides: Partial<StravaIngestMessage> = {}): StravaIngestMessage {
  return {
    source: "strava",
    kind: "create",
    objectType: "activity",
    objectId: ACTIVITY_ID,
    updates: {},
    ...overrides,
  };
}

function apiClient(stub: FetchStub): StravaClient {
  return new StravaClient({
    apiBase: "https://api.example/api/v3",
    tokens: tokenBroker(env, "strava"),
    fetch: stub.fetch,
  });
}

function detailKey(id: number): string {
  return `raw/strava/activities/${id}/detail.json`;
}

function streamsKey(id: number): string {
  return `raw/strava/activities/${id}/streams.json`;
}

function photosPrefix(id: number): string {
  return `raw/strava/activities/${id}/photos/`;
}

async function sourceRow(sourceId: string): Promise<Record<string, unknown> | null> {
  return env.REGISTRY.prepare(
    "SELECT * FROM activity_sources WHERE source = 'strava' AND source_id = ?1",
  )
    .bind(sourceId)
    .first();
}

beforeEach(async () => {
  await clearTokens("strava");
  await tokenBroker(env, "strava").store({
    accessToken: "at",
    refreshToken: "rt",
    expiresAt: Math.floor(Date.now() / 1000) + 21_600,
  });
  await env.REGISTRY.batch([
    env.REGISTRY.prepare("DELETE FROM activity_sources"),
    env.REGISTRY.prepare("DELETE FROM activities"),
  ]);
  const existing = await env.RAW.list({
    prefix: `raw/strava/activities/${ACTIVITY_ID}/`,
  });
  await Promise.all(existing.objects.map((object) => env.RAW.delete(object.key)));
});

function respondByPath(routes: Record<string, () => Response>): (request: Request) => Response {
  return (request) => {
    const url = new URL(request.url);
    for (const [path, respond] of Object.entries(routes)) {
      if (url.pathname === path) {
        return respond();
      }
    }
    throw new Error(`unexpected request: ${url.pathname}`);
  };
}

describe("consumeStravaEvent", () => {
  it("writes detail, streams, and photos and mints a registry activity on create", async () => {
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(DETAIL_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/streams`]: () => new Response(STREAMS_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response(PHOTOS_JSON),
      }),
    );
    const photoStub = stubFetch(() => new Response(new Uint8Array([1, 2, 3])));

    await consumeStravaEvent(message(), testEnv, {
      client: apiClient(stub),
      fetch: photoStub.fetch,
    });

    const storedDetail = await env.RAW.get(detailKey(ACTIVITY_ID));
    expect(await storedDetail?.text()).toBe(DETAIL_JSON);

    const storedStreams = await env.RAW.get(streamsKey(ACTIVITY_ID));
    expect(await storedStreams?.text()).toBe(STREAMS_JSON);

    const storedPhoto = await env.RAW.get(
      `raw/strava/activities/${ACTIVITY_ID}/photos/photo-1.jpg`,
    );
    expect(storedPhoto).not.toBeNull();
    expect(photoStub.requests[0]!.url).toBe("https://cdn.example/5000.jpg");
    // The dimensions of the rendition downloaded, not the first one listed.
    expect(storedPhoto!.customMetadata).toEqual({ width: "4032", height: "3024" });

    const row = await sourceRow(String(ACTIVITY_ID));
    expect(row).toMatchObject({
      indoor: 0,
      raw_keys: JSON.stringify({
        detail: detailKey(ACTIVITY_ID),
        streams: streamsKey(ACTIVITY_ID),
        photos: `raw/strava/activities/${ACTIVITY_ID}/photos/`,
      }),
    });

    const activity = await env.REGISTRY.prepare("SELECT * FROM activities WHERE activity_id = ?1")
      .bind(row!.activity_id as string)
      .first();
    expect(activity).toMatchObject({
      sport: "ride",
      timezone: "America/Los_Angeles",
      timezone_inferred: 0,
      started_at: "2026-07-01T14:00:00.000Z",
      duration_s: 3600,
    });
  });

  // A trainer ride the athlete left typed as a plain Ride is only indoor by
  // Strava's `trainer` flag.
  it("records a trainer ride as indoor", async () => {
    const detail = JSON.stringify({
      ...JSON.parse(DETAIL_JSON),
      sport_type: "Ride",
      trainer: true,
    });
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(detail),
        [`/api/v3/activities/${ACTIVITY_ID}/streams`]: () => new Response(STREAMS_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response("[]"),
      }),
    );

    await consumeStravaEvent(message(), testEnv, { client: apiClient(stub) });

    expect(await sourceRow(String(ACTIVITY_ID))).toMatchObject({ indoor: 1 });
  });

  it("still writes detail and streams and upserts when photos fetch returns 500", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(DETAIL_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/streams`]: () => new Response(STREAMS_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response("boom", { status: 500 }),
      }),
    );

    await consumeStravaEvent(message(), testEnv, { client: apiClient(stub) });

    expect(await env.RAW.get(detailKey(ACTIVITY_ID))).not.toBeNull();
    expect(await env.RAW.get(streamsKey(ACTIVITY_ID))).not.toBeNull();
    const row = await sourceRow(String(ACTIVITY_ID));
    expect(JSON.parse(row!.raw_keys as string)).not.toHaveProperty("photos");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("omits streams.json and its rawKeys entry on a 404", async () => {
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(DETAIL_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/streams`]: () =>
          new Response("not found", { status: 404 }),
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response("[]"),
      }),
    );

    await consumeStravaEvent(message(), testEnv, { client: apiClient(stub) });

    expect(await env.RAW.get(streamsKey(ACTIVITY_ID))).toBeNull();
    const row = await sourceRow(String(ACTIVITY_ID));
    expect(JSON.parse(row!.raw_keys as string)).not.toHaveProperty("streams");
  });

  it("writes nothing and warns on a detail 404", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stub = stubFetch(() => new Response("not found", { status: 404 }));

    const outcome = await consumeStravaEvent(message(), testEnv, {
      client: apiClient(stub),
    });

    expect(outcome).toBe("skipped: activity not found");
    expect(await env.RAW.get(detailKey(ACTIVITY_ID))).toBeNull();
    expect(await sourceRow(String(ACTIVITY_ID))).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("is a no-op on a duplicate create delivery", async () => {
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(DETAIL_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/streams`]: () => new Response(STREAMS_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response(PHOTOS_JSON),
      }),
    );
    const photoStub = stubFetch(() => new Response(new Uint8Array([1])));
    const options = { client: apiClient(stub), fetch: photoStub.fetch };

    await consumeStravaEvent(message(), testEnv, options);
    const firstRow = await sourceRow(String(ACTIVITY_ID));

    await consumeStravaEvent(message(), testEnv, options);
    const secondRow = await sourceRow(String(ACTIVITY_ID));

    expect(secondRow!.activity_id).toBe(firstRow!.activity_id);
    const count = await env.REGISTRY.prepare("SELECT COUNT(*) AS n FROM activities").first<{
      n: number;
    }>();
    expect(count?.n).toBe(1);
    const storedDetail = await env.RAW.get(detailKey(ACTIVITY_ID));
    expect(await storedDetail?.text()).toBe(DETAIL_JSON);
  });

  it("overwrites detail.json on update and does not touch streams or photos", async () => {
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(DETAIL_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/streams`]: () => new Response(STREAMS_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response(PHOTOS_JSON),
      }),
    );
    await consumeStravaEvent(message(), testEnv, { client: apiClient(stub) });

    const retitled = DETAIL_JSON.replace("Morning Gravel", "Evening Gravel");
    const updateStub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(retitled),
      }),
    );

    await consumeStravaEvent(message({ kind: "update" }), testEnv, {
      client: apiClient(updateStub),
    });

    const storedDetail = await env.RAW.get(detailKey(ACTIVITY_ID));
    expect(await storedDetail?.text()).toBe(retitled);
    expect(updateStub.requests).toHaveLength(1);
  });

  it("sets deleted_at on delete and leaves R2 objects and activities row in place", async () => {
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(DETAIL_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/streams`]: () => new Response(STREAMS_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response("[]"),
      }),
    );
    await consumeStravaEvent(message(), testEnv, { client: apiClient(stub) });

    const deleteStub = stubFetch(() => new Response("not found", { status: 404 }));
    await consumeStravaEvent(message({ kind: "delete" }), testEnv, {
      client: apiClient(deleteStub),
    });

    expect(deleteStub.requests).toHaveLength(1);
    const row = await sourceRow(String(ACTIVITY_ID));
    expect(row?.deleted_at).not.toBeNull();
    expect(await env.RAW.get(detailKey(ACTIVITY_ID))).not.toBeNull();
    const activity = await env.REGISTRY.prepare("SELECT * FROM activities WHERE activity_id = ?1")
      .bind(row!.activity_id as string)
      .first();
    expect(activity).not.toBeNull();
  });

  // A deleted activity leaves the staleness query at the same moment it loses
  // its last live source, so nothing would ever select it for publish again.
  // This message is what takes the row off the site.
  it("enqueues publish so the deletion reaches the site", async () => {
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(DETAIL_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/streams`]: () => new Response(STREAMS_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response("[]"),
      }),
    );
    await consumeStravaEvent(message(), testEnv, { client: apiClient(stub) });
    const row = await sourceRow(String(ACTIVITY_ID));
    const send = vi.spyOn(testEnv.TRANSFORM_QUEUE, "send");

    await consumeStravaEvent(message({ kind: "delete" }), testEnv, {
      client: apiClient(stubFetch(() => new Response("not found", { status: 404 }))),
    });

    expect(send).toHaveBeenCalledWith({
      activityId: row?.activity_id,
      stage: "publish",
    });
    send.mockRestore();
  });

  it("keeps the source when Strava still returns the activity", async () => {
    await seedActivity();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const send = vi.spyOn(testEnv.TRANSFORM_QUEUE, "send");

    const outcome = await consumeStravaEvent(message({ kind: "delete" }), testEnv, {
      client: apiClient(stubFetch(() => new Response(DETAIL_JSON))),
    });

    expect(outcome).toBe("skipped: activity still exists");
    const row = await sourceRow(String(ACTIVITY_ID));
    expect(row?.deleted_at).toBeNull();
    expect(row?.updated_at).toBe(SEEDED_UPDATED_AT);
    expect(send).not.toHaveBeenCalled();
    warn.mockRestore();
    send.mockRestore();
  });

  it("keeps the source when the delete cannot be confirmed", async () => {
    await seedActivity();

    await expect(
      consumeStravaEvent(message({ kind: "delete" }), testEnv, {
        client: apiClient(stubFetch(() => new Response("boom", { status: 500 }))),
      }),
    ).rejects.toThrow("fetch failed: 500");

    expect((await sourceRow(String(ACTIVITY_ID)))?.deleted_at).toBeNull();
  });

  it.each<{ name: string; event: StravaIngestMessage }>([
    { name: "create", event: message() },
    { name: "update", event: message({ kind: "update" }) },
    { name: "refresh", event: REFRESH_MESSAGE },
  ])("stores nothing for another athlete's activity on $name", async ({ event }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const detail = JSON.stringify({ ...JSON.parse(DETAIL_JSON), athlete: { id: 1 } });
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(detail),
        [`/api/v3/activities/${ACTIVITY_ID}/streams`]: () => new Response(STREAMS_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response("[]"),
      }),
    );

    const outcome = await consumeStravaEvent(event, testEnv, { client: apiClient(stub) });

    expect(outcome).toBe("skipped: activity belongs to another athlete");
    expect(await env.RAW.get(detailKey(ACTIVITY_ID))).toBeNull();
    expect(await sourceRow(String(ACTIVITY_ID))).toBeNull();
    warn.mockRestore();
  });

  it("enqueues nothing when the deleted source was never recorded", async () => {
    const send = vi.spyOn(testEnv.TRANSFORM_QUEUE, "send");

    await consumeStravaEvent(message({ kind: "delete" }), testEnv, {
      client: apiClient(stubFetch(() => new Response("not found", { status: 404 }))),
    });

    expect(send).not.toHaveBeenCalled();
    send.mockRestore();
  });

  it("clears deleted_at when the activity is upserted again", async () => {
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(DETAIL_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/streams`]: () => new Response(STREAMS_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response("[]"),
      }),
    );
    await consumeStravaEvent(message(), testEnv, { client: apiClient(stub) });
    await consumeStravaEvent(message({ kind: "delete" }), testEnv, {
      client: apiClient(stubFetch(() => new Response("not found", { status: 404 }))),
    });
    expect((await sourceRow(String(ACTIVITY_ID)))?.deleted_at).not.toBeNull();
    await consumeStravaEvent(message(), testEnv, { client: apiClient(stub) });

    const row = await sourceRow(String(ACTIVITY_ID));
    expect(row?.deleted_at).toBeNull();
  });

  it("throws RateLimitedError on a 429 from the detail fetch", async () => {
    const stub = stubFetch(() => new Response("slow down", { status: 429 }));

    await expect(
      consumeStravaEvent(message(), testEnv, { client: apiClient(stub) }),
    ).rejects.toThrow(RateLimitedError);
  });

  it("does not fetch and warns on an athlete event", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stub = stubFetch(() => {
      throw new Error("athlete events should not fetch");
    });

    const outcome = await consumeStravaEvent(message({ objectType: "athlete" }), testEnv, {
      client: apiClient(stub),
    });

    // The log entry carries the athlete id, so an unnamed outcome would read
    // as an activity that ingested cleanly.
    expect(outcome).toBe("skipped: athlete event, handled manually");
    expect(stub.requests).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

const SEEDED_UPDATED_AT = "2000-01-01T00:00:00.000Z";

// A put replaces custom metadata, so a surviving seal proves the object was
// left alone. Comparing timestamps would not: two writes can land in the same
// millisecond.
async function sealDetail(text: string): Promise<void> {
  await env.RAW.put(detailKey(ACTIVITY_ID), text, {
    customMetadata: { seal: "intact" },
  });
}

async function detailSeal(): Promise<string | undefined> {
  const object = await env.RAW.head(detailKey(ACTIVITY_ID));
  return object?.customMetadata?.seal;
}

// Leaves the activity as a create would: detail and streams in R2, a registry
// row, no photos. The row's updated_at is backdated so any later upsert shows.
async function seedActivity(): Promise<void> {
  const stub = stubFetch(
    respondByPath({
      [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(DETAIL_JSON),
      [`/api/v3/activities/${ACTIVITY_ID}/streams`]: () => new Response(STREAMS_JSON),
      [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response("[]"),
    }),
  );
  await consumeStravaEvent(message(), testEnv, { client: apiClient(stub) });
  await env.REGISTRY.prepare(
    "UPDATE activity_sources SET updated_at = ?1 WHERE source = 'strava' AND source_id = ?2",
  )
    .bind(SEEDED_UPDATED_AT, String(ACTIVITY_ID))
    .run();
  await sealDetail(DETAIL_JSON);
}

describe("consumeStravaEvent on a refresh", () => {
  it("writes nothing when the detail matches what R2 holds", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await seedActivity();
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(DETAIL_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response("[]"),
      }),
    );

    const outcome = await consumeStravaEvent(REFRESH_MESSAGE, testEnv, {
      client: apiClient(stub),
    });

    expect(outcome).toBe("ok: nothing changed");
    expect(await detailSeal()).toBe("intact");
    const row = await sourceRow(String(ACTIVITY_ID));
    expect(row!.updated_at).toBe(SEEDED_UPDATED_AT);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("rewrites detail and upserts when the title changed", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await seedActivity();
    const retitled = DETAIL_JSON.replace("Morning Gravel", "Evening Gravel");
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(retitled),
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response("[]"),
      }),
    );

    await consumeStravaEvent(REFRESH_MESSAGE, testEnv, {
      client: apiClient(stub),
    });

    const stored = await env.RAW.get(detailKey(ACTIVITY_ID));
    expect(await stored?.text()).toBe(retitled);
    expect(await detailSeal()).toBeUndefined();
    const row = await sourceRow(String(ACTIVITY_ID));
    expect(row!.updated_at).not.toBe(SEEDED_UPDATED_AT);
    expect(JSON.parse(row!.raw_keys as string)).toEqual({
      detail: detailKey(ACTIVITY_ID),
      streams: streamsKey(ACTIVITY_ID),
    });
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it("downloads a new photo and leaves the one already in R2 alone", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await seedActivity();
    await env.RAW.put(`${photosPrefix(ACTIVITY_ID)}photo-1.jpg`, new Uint8Array([9]));
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(DETAIL_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response(TWO_PHOTOS_JSON),
      }),
    );
    const photoStub = stubFetch(() => new Response(new Uint8Array([1, 2, 3])));

    await consumeStravaEvent(REFRESH_MESSAGE, testEnv, {
      client: apiClient(stub),
      fetch: photoStub.fetch,
    });

    expect(photoStub.requests.map((request) => request.url)).toEqual([
      "https://cdn.example/photo-2-5000.jpg",
    ]);
    const kept = await env.RAW.get(`${photosPrefix(ACTIVITY_ID)}photo-1.jpg`);
    expect(new Uint8Array(await kept!.arrayBuffer())).toEqual(new Uint8Array([9]));
    const added = await env.RAW.head(`${photosPrefix(ACTIVITY_ID)}photo-2.jpg`);
    expect(added).not.toBeNull();
    // Strava sent no `sizes`, so nothing is guessed.
    expect(added!.customMetadata).toEqual({});

    const row = await sourceRow(String(ACTIVITY_ID));
    expect(row!.updated_at).not.toBe(SEEDED_UPDATED_AT);
    expect(JSON.parse(row!.raw_keys as string)).toMatchObject({
      photos: photosPrefix(ACTIVITY_ID),
    });
    expect(await detailSeal()).toBe("intact");
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it("fills in streams a create never stored", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await seedActivity();
    await env.RAW.delete(streamsKey(ACTIVITY_ID));
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}`]: () => new Response(DETAIL_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/streams`]: () => new Response(STREAMS_JSON),
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response("[]"),
      }),
    );

    await consumeStravaEvent(REFRESH_MESSAGE, testEnv, {
      client: apiClient(stub),
    });

    const stored = await env.RAW.get(streamsKey(ACTIVITY_ID));
    expect(await stored?.text()).toBe(STREAMS_JSON);
    const row = await sourceRow(String(ACTIVITY_ID));
    expect(JSON.parse(row!.raw_keys as string)).toMatchObject({
      streams: streamsKey(ACTIVITY_ID),
    });
    log.mockRestore();
  });

  it("warns and writes nothing when the activity was deleted upstream", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await seedActivity();
    const stub = stubFetch(() => new Response("not found", { status: 404 }));

    const outcome = await consumeStravaEvent(REFRESH_MESSAGE, testEnv, {
      client: apiClient(stub),
    });

    expect(outcome).toBe("skipped: activity not found");
    expect(stub.requests).toHaveLength(1);
    expect(await detailSeal()).toBe("intact");
    const row = await sourceRow(String(ACTIVITY_ID));
    expect(row!.updated_at).toBe(SEEDED_UPDATED_AT);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("consumeStravaEvent on a photos message", () => {
  // The read cost is the whole reason the kind exists: a refresh would spend
  // two further reads on detail and streams that the backfill population
  // already has archived.
  it("downloads photos and spends one Strava read doing it", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await seedActivity();
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response(PHOTOS_JSON),
      }),
    );
    const photoStub = stubFetch(() => new Response(new Uint8Array([1, 2, 3])));

    const outcome = await consumeStravaEvent(PHOTOS_MESSAGE, testEnv, {
      client: apiClient(stub),
      fetch: photoStub.fetch,
    });

    expect(outcome).toBeUndefined();
    expect(stub.requests.map((request) => new URL(request.url).pathname)).toEqual([
      `/api/v3/activities/${ACTIVITY_ID}/photos`,
    ]);
    expect(await env.RAW.head(`${photosPrefix(ACTIVITY_ID)}photo-1.jpg`)).not.toBeNull();
    expect(await detailSeal()).toBe("intact");

    const row = await sourceRow(String(ACTIVITY_ID));
    expect(JSON.parse(row!.raw_keys as string)).toEqual({
      detail: detailKey(ACTIVITY_ID),
      streams: streamsKey(ACTIVITY_ID),
      photos: photosPrefix(ACTIVITY_ID),
    });
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it("records no photos key for an activity that has none", async () => {
    await seedActivity();
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response("[]"),
      }),
    );

    const outcome = await consumeStravaEvent(PHOTOS_MESSAGE, testEnv, {
      client: apiClient(stub),
    });

    expect(outcome).toBe("ok: no photos");
    const row = await sourceRow(String(ACTIVITY_ID));
    expect(row!.updated_at).toBe(SEEDED_UPDATED_AT);
    expect(JSON.parse(row!.raw_keys as string)).not.toHaveProperty("photos");
  });

  // The drain deletes a target when it enqueues it, so an activity whose
  // downloads all failed has nothing left to bring it back. Acking would make
  // that indistinguishable from an activity that has no photos at all.
  it("throws when the listing named photos and none of them downloaded", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await seedActivity();
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response(PHOTOS_JSON),
      }),
    );
    const photoStub = stubFetch(() => new Response("nope", { status: 503 }));

    await expect(
      consumeStravaEvent(PHOTOS_MESSAGE, testEnv, {
        client: apiClient(stub),
        fetch: photoStub.fetch,
      }),
    ).rejects.toThrow("photo sync incomplete");

    const row = await sourceRow(String(ACTIVITY_ID));
    expect(row!.updated_at).toBe(SEEDED_UPDATED_AT);
    expect(JSON.parse(row!.raw_keys as string)).not.toHaveProperty("photos");
    warn.mockRestore();
  });

  it("throws when the photo listing itself could not be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await seedActivity();
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response("boom", { status: 500 }),
      }),
    );

    await expect(
      consumeStravaEvent(PHOTOS_MESSAGE, testEnv, { client: apiClient(stub) }),
    ).rejects.toThrow("photo sync incomplete");
    warn.mockRestore();
  });

  it("writes nothing when the photo is already archived and keyed", async () => {
    await seedActivity();
    await env.RAW.put(`${photosPrefix(ACTIVITY_ID)}photo-1.jpg`, new Uint8Array([9]));
    await env.REGISTRY.prepare(
      "UPDATE activity_sources SET raw_keys = ?1 WHERE source = 'strava' AND source_id = ?2",
    )
      .bind(
        JSON.stringify({
          detail: detailKey(ACTIVITY_ID),
          streams: streamsKey(ACTIVITY_ID),
          photos: photosPrefix(ACTIVITY_ID),
        }),
        String(ACTIVITY_ID),
      )
      .run();
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response(PHOTOS_JSON),
      }),
    );

    const outcome = await consumeStravaEvent(PHOTOS_MESSAGE, testEnv, {
      client: apiClient(stub),
    });

    expect(outcome).toBe("ok: nothing changed");
    const row = await sourceRow(String(ACTIVITY_ID));
    expect(row!.updated_at).toBe(SEEDED_UPDATED_AT);
  });

  // The `photos` raw key holds a prefix, so it is already recorded once the
  // first photo lands and every photo after that leaves `raw_keys` identical.
  // Nothing then moved `updated_at`, the staleness query never selected the
  // activity, and the site kept a photo list one short.
  it("marks the source stale when a photo lands under a recorded prefix", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await seedActivity();
    await env.REGISTRY.prepare(
      "UPDATE activity_sources SET raw_keys = ?1 WHERE source = 'strava' AND source_id = ?2",
    )
      .bind(
        JSON.stringify({
          detail: detailKey(ACTIVITY_ID),
          streams: streamsKey(ACTIVITY_ID),
          photos: photosPrefix(ACTIVITY_ID),
        }),
        String(ACTIVITY_ID),
      )
      .run();
    const stub = stubFetch(
      respondByPath({
        [`/api/v3/activities/${ACTIVITY_ID}/photos`]: () => new Response(PHOTOS_JSON),
      }),
    );
    const photoStub = stubFetch(() => new Response(new Uint8Array([7])));

    await consumeStravaEvent(PHOTOS_MESSAGE, testEnv, {
      client: apiClient(stub),
      fetch: photoStub.fetch,
    });

    const row = await sourceRow(String(ACTIVITY_ID));
    expect(row!.updated_at).not.toBe(SEEDED_UPDATED_AT);
    expect(JSON.parse(row!.raw_keys as string).photos).toBe(photosPrefix(ACTIVITY_ID));
    log.mockRestore();
  });

  it("throws RateLimitedError on a 429 from the photo listing", async () => {
    await seedActivity();
    const stub = stubFetch(() => new Response("rate limited", { status: 429 }));

    await expect(
      consumeStravaEvent(PHOTOS_MESSAGE, testEnv, { client: apiClient(stub) }),
    ).rejects.toThrow(RateLimitedError);
  });
});
