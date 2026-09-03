import assert from "node:assert/strict";
import test from "node:test";
import type { ReviewObservation } from "../src/domain/review.js";
import {
  createNotifierResolver,
  createNotifiers,
  formatMessage,
  notifyAll,
} from "../src/notifier.js";

const review: ReviewObservation = {
  packageName: "com.example.app",
  reviewId: "review-1",
  authorName: "리뷰어",
  text: "제목\t본문",
  starRating: 4,
  reviewerLanguage: "ko",
  appVersionCode: 42,
  appVersionName: "1.2.0",
  lastModifiedAt: "2026-09-03T00:00:00.000Z",
};

test("리뷰 내용을 읽기 좋은 메시지로 만든다", () => {
  const message = formatMessage({ kind: "new", previous: null, review });
  assert.match(message, /Google Play User Review Ping/);
  assert.match(message, /★★★★☆ \(4\/5\)/);
  assert.match(message, /제목\n본문/);
  assert.match(message, /앱 1.2.0 \(42\)/);
});

test("수정 리뷰의 별점 변경을 표시한다", () => {
  const message = formatMessage({
    kind: "updated",
    previous: {
      lastModifiedAt: "2026-09-02T00:00:00.000Z",
      starRating: 2,
      text: "이전 내용",
      observedAt: "2026-09-02T00:01:00.000Z",
    },
    review,
  });
  assert.match(message, /별점 변경: 2 → 4/);
});

test("Slack, Discord, Teams에 각 플랫폼 형식으로 전송한다", async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  const fetcher = async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return { ok: true, status: 200 };
  };
  const notifiers = createNotifiers({
    SLACK_WEBHOOK_URL: "https://hooks.example/slack",
    DISCORD_WEBHOOK_URL: "https://hooks.example/discord",
    TEAMS_WEBHOOK_URL: "https://hooks.example/teams",
  }, fetcher);

  await notifyAll(notifiers, { kind: "new", previous: null, review });

  assert.equal(calls.length, 3);
  assert.equal(typeof (calls[0]?.body as { text?: unknown }).text, "string");
  assert.equal(typeof (calls[1]?.body as { content?: unknown }).content, "string");
  const teams = calls[2]?.body as {
    attachments?: Array<{ content?: { type?: string } }>;
  };
  assert.equal(teams.attachments?.[0]?.content?.type, "AdaptiveCard");
});

test("앱별 라우팅은 전역 웹훅 대신 지정한 채널을 쓴다", async () => {
  const urls: string[] = [];
  const resolver = createNotifierResolver(
    [{
      packageName: "com.example.app",
      discordWebhookEnv: "DISCORD_APP",
    }],
    {
      SLACK_WEBHOOK_URL: "https://hooks.example/global",
      DISCORD_APP: "https://hooks.example/app",
    },
    async (url) => {
      urls.push(url);
      return { ok: true, status: 204 };
    },
  );

  await notifyAll(resolver("com.example.app"), {
    kind: "new",
    previous: null,
    review,
  });
  assert.deepEqual(urls, ["https://hooks.example/app"]);
});

test("설정한 앱별 웹훅 환경 변수가 없으면 시작을 거부한다", () => {
  assert.throws(
    () => createNotifierResolver(
      [{ packageName: "com.example.app", teamsWebhookEnv: "TEAMS_APP" }],
      {},
    ),
    /TEAMS_APP가 필요합니다/,
  );
});
