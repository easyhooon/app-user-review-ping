import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Config } from "../src/config.js";
import type { ReviewObservation } from "../src/domain/review.js";
import type { NotificationEvent, Notifier } from "../src/notifier.js";
import { pollOnce } from "../src/poller.js";

function makeReview(overrides: Partial<ReviewObservation> = {}): ReviewObservation {
  return {
    packageName: "com.example.app",
    reviewId: "review-1",
    authorName: "리뷰어",
    text: "좋아요",
    starRating: 5,
    lastModifiedAt: "2026-09-03T00:00:00.000Z",
    ...overrides,
  };
}

async function withPoller(
  run: (config: Config, events: NotificationEvent[]) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "play-user-review-poller-"));
  const config: Config = {
    pollIntervalSeconds: 900,
    stateFile: join(directory, "state.json"),
    apps: [{ packageName: "com.example.app" }],
  };
  const events: NotificationEvent[] = [];
  try {
    await run(config, events);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("첫 실행은 기준점만 저장하고 이후 신규 리뷰를 한 번 알린다", async () => {
  await withPoller(async (config, events) => {
    let reviews: ReviewObservation[] = [];
    const client = { listReviews: async () => reviews };
    const notifier: Notifier = {
      send: async (event) => { events.push(event); },
    };
    const resolver = () => [notifier];

    assert.deepEqual(await pollOnce(config, client, resolver), {
      apps: 1,
      reviews: 0,
      notifications: 0,
    });

    reviews = [makeReview()];
    assert.equal((await pollOnce(config, client, resolver)).notifications, 1);
    assert.equal((await pollOnce(config, client, resolver)).notifications, 0);
    assert.deepEqual(events.map((event) => event.kind), ["new"]);
  });
});

test("기존 리뷰 수정은 한 번 알리고 변경 전 정보를 전달한다", async () => {
  await withPoller(async (config, events) => {
    let reviews = [makeReview()];
    const client = { listReviews: async () => reviews };
    const notifier: Notifier = {
      send: async (event) => { events.push(event); },
    };
    const resolver = () => [notifier];

    await pollOnce(config, client, resolver);
    reviews = [makeReview({
      text: "수정했어요",
      starRating: 3,
      lastModifiedAt: "2026-09-03T01:00:00.000Z",
    })];
    assert.equal((await pollOnce(config, client, resolver)).notifications, 1);
    assert.equal(events[0]?.kind, "updated");
    assert.equal(events[0]?.previous?.starRating, 5);
    assert.equal((await pollOnce(config, client, resolver)).notifications, 0);
  });
});

test("웹훅 실패 시 상태를 저장하지 않아 다음 폴링에서 재시도한다", async () => {
  await withPoller(async (config, events) => {
    let reviews: ReviewObservation[] = [];
    const client = { listReviews: async () => reviews };
    let fail = true;
    const notifier: Notifier = {
      send: async (event) => {
        if (fail) throw new Error("webhook failed");
        events.push(event);
      },
    };
    const resolver = () => [notifier];

    await pollOnce(config, client, resolver);
    reviews = [makeReview()];
    await assert.rejects(pollOnce(config, client, resolver), /webhook failed/);
    fail = false;
    assert.equal((await pollOnce(config, client, resolver)).notifications, 1);
    assert.equal(events.length, 1);
  });
});
