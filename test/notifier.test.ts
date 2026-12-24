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
  assert.match(message, /App User Review Ping/);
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

test("반다라트 Android와 iOS 알림의 제목과 스토어 링크를 구분한다", () => {
  const android = formatMessage({
    kind: "new",
    previous: null,
    review: { ...review, packageName: "com.nexters.bandalart" },
  });
  const ios = formatMessage({
    kind: "updated",
    previous: null,
    review: {
      ...review,
      packageName: "반다라트 iOS",
      store: "app-store",
      storeUrl: "https://apps.apple.com/app/id6743101965",
    },
  });
  assert.match(android, /^\[반다라트 · Android\] ⭐ 새 사용자 리뷰/);
  assert.match(android, /스토어: https:\/\/play\.google\.com\/store\/apps\/details\?id=com\.nexters\.bandalart/);
  assert.doesNotMatch(android, /apps\.apple\.com/);
  assert.match(ios, /^\[반다라트 · iOS\] ✏️ 사용자 리뷰 수정/);
  assert.match(ios, /스토어: https:\/\/apps\.apple\.com\/app\/id6743101965/);
  assert.doesNotMatch(ios, /play\.google\.com/);
});

test("여비 Android와 출시 iOS 알림의 제목과 스토어 링크를 구분한다", () => {
  const android = formatMessage({
    kind: "new",
    previous: null,
    review: { ...review, packageName: "com.yeobee" },
  });
  const ios = formatMessage({
    kind: "updated",
    previous: null,
    review: {
      ...review,
      packageName: "여비 iOS",
      store: "app-store",
      storeUrl: "https://apps.apple.com/app/id6475346701",
    },
  });
  assert.match(android, /^\[여비 · Android\] ⭐ 새 사용자 리뷰/);
  assert.match(android, /스토어: https:\/\/play\.google\.com\/store\/apps\/details\?id=com\.yeobee/);
  assert.doesNotMatch(android, /apps\.apple\.com/);
  assert.match(ios, /^\[여비 · iOS\] ✏️ 사용자 리뷰 수정/);
  assert.match(ios, /스토어: https:\/\/apps\.apple\.com\/app\/id6475346701/);
  assert.doesNotMatch(ios, /play\.google\.com/);
});

test("키꾸와 RemoteScreen 알림에 앱과 플랫폼 제목을 붙인다", () => {
  const titleOf = (packageName: string, store?: "app-store") =>
    formatMessage({ kind: "new", previous: null, review: { ...review, packageName, store } }).split("\n")[0];
  assert.equal(titleOf("키꾸 iOS", "app-store"), "[키꾸 · iOS] ⭐ 새 사용자 리뷰");
  assert.equal(titleOf("RemoteScreen iOS", "app-store"), "[RemoteScreen · iOS] ⭐ 새 사용자 리뷰");
  assert.equal(titleOf("io.github.teamentry.kiku"), "[키꾸 · Android] ⭐ 새 사용자 리뷰");
  assert.equal(titleOf("com.sharing.screen.android"), "[RemoteScreen · Android] ⭐ 새 사용자 리뷰");
  // 스토어가 다르면 같은 이름이어도 표를 섞지 않는다.
  assert.match(titleOf("키꾸 iOS"), /^\[App User Review Ping\]/);
  assert.match(titleOf("toString", "app-store"), /^\[App User Review Ping\]/);
});

test("Play 앱 표에 있는 Android 알림에만 Play 스토어 링크를 붙인다", () => {
  const messageOf = (packageName: string) =>
    formatMessage({ kind: "new", previous: null, review: { ...review, packageName } });
  assert.match(
    messageOf("io.github.teamentry.kiku"),
    /스토어: https:\/\/play\.google\.com\/store\/apps\/details\?id=io\.github\.teamentry\.kiku$/,
  );
  assert.doesNotMatch(messageOf("com.example.app"), /스토어:/);
  assert.doesNotMatch(messageOf("toString"), /스토어:/);
});

test("테스트 알림은 제목에서 실제 후기가 아님을 표시한다", () => {
  const message = formatMessage({
    kind: "new",
    previous: null,
    test: true,
    review: { ...review, packageName: "com.yeobee" },
  });
  assert.match(message, /^\[테스트 알림\] \[여비 · Android\]/);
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
  assert.equal(typeof (calls[1]?.body as { embeds?: Array<{ title: string }> }).embeds?.[0]?.title, "string");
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

test("원문과 번역이 길어도 한 Discord 알림에 두 문단을 남기고 멘션·마크다운을 무력화한다", () => {
  const content = formatMessage({
    kind: "new", previous: null,
    review: { ...review, text: "Original @everyone • [link](https://example.test/) " + "🌱".repeat(1800) },
    korean: "번역 **제목** " + "🍀".repeat(1500),
  }, { maxLength: 2000 });
  assert.ok(content.length <= 2000);
  assert.match(content, /원문\nOriginal @\u200beveryone/);
  assert.match(content, /한국어 번역\n번역 \\\*\\\*제목\\\*\\\*/);
  assert.doesNotMatch(content, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
});
