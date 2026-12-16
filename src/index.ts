import {
  handleConsumeLog,
  handleFieldBackfill,
  handleLake,
  handlePipeline,
  handleReconcile,
  handlePhotoBackfill,
  handlePhotoBackfillTargets,
  handlePhotoSizes,
  handleStravaBackfill,
  handleTransform,
  handleWahooBackfill,
  handleWahooIngest,
  handleWahooProbe,
} from "./admin";
import { buildLake, LAKE_CRON } from "./lake/build";
import { appendConsumeLog, consumeLogEntry, type ConsumeLogEntry } from "./consumelog";
import { RateLimitedError, type IngestMessage } from "./ingest";
import { drainPhotoBackfillTargets, PHOTO_CRON } from "./strava/backfill";
import { consumeStravaEvent } from "./strava/consume";
import { reconcileStravaActivities } from "./strava/reconcile";
import {
  handleAuthorize as stravaAuthorize,
  handleCallback as stravaCallback,
} from "./strava/routes";
import {
  handleWebhookEvent as stravaWebhookEvent,
  handleWebhookVerify as stravaWebhookVerify,
} from "./strava/webhook";
import { errorAttributes, ingestAttributes, traceMessages, traced } from "./trace";
import { consumeTransformBatch, TRANSFORM_QUEUE, type TransformMessage } from "./transform/consume";
import { reconcileTransform, SWEEP_CRON } from "./transform/enqueue";
import { consumeWahooEvent } from "./wahoo/consume";
import { handleAuthorize as wahooAuthorize, handleCallback as wahooCallback } from "./wahoo/routes";
import { handleWebhookEvent as wahooWebhookEvent } from "./wahoo/webhook";

// The runtime resolves the durable_objects binding against the entry point's
// exports.
export { TokenBroker } from "./tokens/broker";
export { DecodeContainer } from "./transform/container";

// Both sources budget over nested windows: Wahoo 200 per 5 minutes, 1,000
// per hour and 5,000 per day, Strava 100 per 15 minutes and 1,000 per day.
// Clearing only the shortest window is not enough, because a backlog bigger
// than that window's budget retries fast enough to keep the longer windows
// exhausted and never drains. Each attempt therefore walks out to the next
// window.
//
// The ladder stops at an hour because parking every message for an hour
// already holds the consumer to the hourly budget: it drains until the cap
// bites, parks, and resumes an hour later. Longer rungs buy no extra
// headroom and cost dead time, and the errors are asymmetric. Guessing
// short wastes one probe request per batch, while guessing long strands the
// whole backlog. `attempts` never resets, so a message that earned high
// attempts during an outage would otherwise draw the longest rung forever
// after the budget recovered.
const RATE_LIMIT_BACKOFF_S: Record<IngestMessage["source"], number[]> = {
  strava: [15 * 60, 15 * 60, 30 * 60, 60 * 60],
  wahoo: [5 * 60, 5 * 60, 15 * 60, 60 * 60],
};
const RETRY_DELAY_S = 60;

// `attempts` counts the delivery in progress, so it starts at 1.
function rateLimitDelayS(source: IngestMessage["source"], attempts: number): number {
  const ladder = RATE_LIMIT_BACKOFF_S[source];
  const step = Math.min(Math.max(attempts, 1), ladder.length);
  return ladder[step - 1]!;
}

function consumeEvent(message: IngestMessage, env: Env): Promise<string | undefined> {
  return message.source === "wahoo"
    ? consumeWahooEvent(message, env)
    : consumeStravaEvent(message, env);
}

export interface BatchOptions {
  consume?: (message: IngestMessage, env: Env) => Promise<string | undefined>;
}

// Answers with the outcome the consume log records.
async function consumeOne(
  message: Message<IngestMessage>,
  env: Env,
  consume: NonNullable<BatchOptions["consume"]>,
  exhausted: Map<IngestMessage["source"], number>,
  span: Span,
): Promise<string> {
  const source = message.body.source;
  const parked = exhausted.get(source);
  if (parked !== undefined) {
    message.retry({ delaySeconds: parked });
    span.setAttributes({ "hub.outcome": "rate-limited" });
    return "rate-limited";
  }
  try {
    const outcome = (await consume(message.body, env)) ?? "ok";
    message.ack();
    span.setAttributes({ "hub.outcome": outcome });
    return outcome;
  } catch (error) {
    if (error instanceof RateLimitedError) {
      const delaySeconds = error.retryAfterS ?? rateLimitDelayS(source, message.attempts);
      exhausted.set(source, delaySeconds);
      message.retry({ delaySeconds });
      span.setAttributes({ "hub.outcome": "rate-limited" });
      return "rate-limited";
    }
    console.error(`failed to consume ${message.body.source} event: ${String(error)}`);
    message.retry({ delaySeconds: RETRY_DELAY_S });
    span.setAttributes({ "hub.outcome": "error", ...errorAttributes(error) });
    return `error: ${String(error)}`;
  }
}

export async function consumeBatch(
  batch: MessageBatch<IngestMessage>,
  env: Env,
  options: BatchOptions = {},
): Promise<void> {
  const consume = options.consume ?? consumeEvent;
  const trail: ConsumeLogEntry[] = [];
  // A 429 means the source's whole budget window is spent, so every later
  // message from that source would spend a request only to earn the same
  // 429. Parking them unattempted is what lets the window recover: without
  // it a large backlog keeps its own budget exhausted and never drains.
  const exhausted = new Map<IngestMessage["source"], number>();
  for (const message of batch.messages) {
    // The `exhausted` map is check-then-act: message N's 429 has to land
    // before N+1 is attempted, or the parking parks nothing.
    // oxlint-disable-next-line no-await-in-loop
    const outcome = await traced(
      "hub.ingest",
      {
        ...ingestAttributes(message.body),
        "hub.queue": batch.queue,
        "hub.attempts": message.attempts,
      },
      (span) => consumeOne(message, env, consume, exhausted, span),
    ); // ast-grep-ignore: await-in-for-of
    trail.push(consumeLogEntry(message.body, outcome));
  }
  try {
    await appendConsumeLog(env.TOKENS, trail);
  } catch (error) {
    console.warn(`consume log write failed: ${String(error)}`);
  }
}

// The handler stamps the event's identity on the span once it parses one, so a
// rejected or ignored delivery still shows up with its status.
async function traceWebhook(
  provider: IngestMessage["source"],
  handle: (span: Span) => Promise<Response>,
): Promise<Response> {
  return traced("hub.webhook", { "hub.provider": provider }, async (span) => {
    const response = await handle(span);
    span.setAttributes({ "hub.status": response.status });
    return response;
  });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true });
    }
    if (url.pathname === "/auth/strava") {
      return stravaAuthorize(url, env);
    }
    if (url.pathname === "/auth/strava/callback") {
      return stravaCallback(url, env);
    }
    if (url.pathname === "/webhooks/strava") {
      if (request.method === "GET") {
        return stravaWebhookVerify(url, env);
      }
      if (request.method === "POST") {
        return traceWebhook("strava", (span) => stravaWebhookEvent(request, env, span));
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (url.pathname === "/auth/wahoo") {
      return wahooAuthorize(url, env);
    }
    if (url.pathname === "/auth/wahoo/callback") {
      return wahooCallback(url, env);
    }
    if (url.pathname === "/webhooks/wahoo") {
      if (request.method === "POST") {
        return traceWebhook("wahoo", (span) => wahooWebhookEvent(request, env, span));
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (url.pathname === "/admin/reconcile") {
      if (request.method === "POST") {
        return handleReconcile(request, env);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (url.pathname === "/admin/strava-backfill") {
      if (request.method === "POST") {
        return handleStravaBackfill(request, env);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (url.pathname === "/admin/photo-backfill") {
      if (request.method === "POST") {
        return handlePhotoBackfill(request, env);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (url.pathname === "/admin/photo-backfill/targets") {
      if (request.method === "POST") {
        return handlePhotoBackfillTargets(request, env);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (url.pathname === "/admin/wahoo-backfill") {
      if (request.method === "POST") {
        return handleWahooBackfill(request, env);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (url.pathname === "/admin/wahoo-probe") {
      if (request.method === "GET") {
        return handleWahooProbe(request, env);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (url.pathname === "/admin/wahoo-ingest") {
      if (request.method === "POST") {
        return handleWahooIngest(request, env);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (url.pathname === "/admin/pipeline") {
      if (request.method === "GET") {
        return handlePipeline(request, env);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (url.pathname === "/admin/transform") {
      if (request.method === "POST") {
        return handleTransform(request, env);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (url.pathname === "/admin/field-backfill") {
      if (request.method === "POST") {
        return handleFieldBackfill(request, env);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (url.pathname === "/admin/photo-sizes") {
      if (request.method === "POST") {
        return handlePhotoSizes(request, env);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (url.pathname === "/admin/lake") {
      if (request.method === "GET" || request.method === "POST") {
        return handleLake(request, env);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (url.pathname === "/admin/consume-log") {
      if (request.method === "GET") {
        return handleConsumeLog(request, env);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }
    return new Response("Not Found", { status: 404 });
  },

  // One job per trigger, told apart by the cron expression. The transform
  // sweep reads what the registry already holds, so it needs nothing from
  // Strava and runs on its own schedule.
  async scheduled(controller, env): Promise<void> {
    if (controller.cron === LAKE_CRON) {
      const { registry, start } = await buildLake(env);
      console.log(
        start.accepted
          ? `lake build started from ${registry.activities} activities`
          : "lake build already running, skipping this trigger",
      );
      return;
    }

    if (controller.cron === SWEEP_CRON) {
      const enqueued = await reconcileTransform(env);
      console.log(`transform reconciliation enqueued ${enqueued} messages`);
      return;
    }

    if (controller.cron === PHOTO_CRON) {
      const { enqueued, dropped, unknown, pending } = await drainPhotoBackfillTargets(env);
      console.log(
        `photo backfill enqueued ${enqueued}, dropped ${dropped} already-archived and ${unknown} unregistered targets, ${pending} left`,
      );
      return;
    }

    try {
      const { enqueued, refreshed } = await reconcileStravaActivities(env);
      console.log(
        `Strava reconciliation enqueued ${enqueued} new and ${refreshed} refresh messages`,
      );
    } catch (error) {
      if (!(error instanceof RateLimitedError)) {
        throw error;
      }
      // The next daily run resumes from the same high-water mark, so there's
      // nothing to retry now.
      console.warn("Strava reconciliation rate limited, ending run");
    }
  },

  async queue(batch, env): Promise<void> {
    if (batch.queue === TRANSFORM_QUEUE) {
      await traceMessages(
        batch as MessageBatch<TransformMessage>,
        "hub.transform",
        ({ body }) => ({
          "hub.message_kind": body.stage,
          "hub.activity_id": body.activityId,
          "hub.correlation_id": body.activityId,
        }),
        async (wrapped) => {
          const summary = await consumeTransformBatch(wrapped, env);
          console.log(`transform batch: ${JSON.stringify(summary)}`);
        },
      );
      return;
    }
    await consumeBatch(batch as MessageBatch<IngestMessage>, env);
  },
} satisfies ExportedHandler<Env, IngestMessage | TransformMessage>;
