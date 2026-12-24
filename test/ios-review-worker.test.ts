import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { reviewRevision } from "../src/app-store-reviews.js";
import { seedSql } from "../src/ios-review-seed.js";
import { pollReviewWorker, type ReviewWorkerEnv } from "../src/ios-review-worker.js";

// node:sqlite를 D1 API 모양으로 감싼다. 실제 마이그레이션 SQL을 그대로 적용한다.
async function d1(counter: { queries: number }): Promise<ReviewWorkerEnv["DB"] & { raw: DatabaseSync }> {
  const db = new DatabaseSync(":memory:");
  db.exec(await readFile("migrations/0001_ios_reviews.sql", "utf8"));
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...values: unknown[]) => statement(sql, values),
    async first<T>() { counter.queries++; return (db.prepare(sql).get(...(args as never[])) ?? null) as T | null; },
    async all<T>() { counter.queries++; return { results: db.prepare(sql).all(...(args as never[])) as T[] }; },
    async run() { counter.queries++; return { meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) } }; },
  });
  return {
    raw: db,
    prepare: (sql) => statement(sql),
    async batch(statements) {
      db.exec("BEGIN");
      try { for (const item of statements) await item.run(); db.exec("COMMIT"); } catch (error) { db.exec("ROLLBACK"); throw error; }
      return [];
    },
  };
}

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });

interface Review { id: string; rating: number; title?: string; body: string; created: string }

function review(id: string, overrides: Partial<Review> = {}): Review {
  return { id, rating: 5, title: `제목 ${id}`, body: `본문 ${id}`, created: `2026-11-0${id.length % 9 + 1}T00:00:00Z`, ...overrides };
}

function embedText(body: { embeds: [{ title: string; description: string; color: number; footer: { text: string }; url?: string }]; allowed_mentions: unknown }): string {
  assert.equal(body.embeds.length, 1);
  const e = body.embeds[0];
  assert.ok(e.title.length <= 256 && e.description.length <= 4096);
  assert.ok(Number.isInteger(e.color));
  return [e.title, e.footer.text, e.description, ...(e.url ? [`스토어: ${e.url}`] : [])].join("\n");
}

async function fixture(options: { discordStatus?: number } = {}) {
  const counter = { queries: 0 };
  const db = await d1(counter);
  const state = { reviews: [] as Review[], discordStatus: options.discordStatus ?? 200, sent: [] as string[], discordCalls: 0 };
  const env: ReviewWorkerEnv = {
    DB: db,
    APP_NAME: "여비 iOS",
    APP_STORE_ID: "6475346701",
    DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/123/test",
    APP_STORE_CONNECT_KEY_TYPE: "individual",
    APP_STORE_CONNECT_KEY_ID: "TESTKEY123",
    APP_STORE_CONNECT_PRIVATE_KEY: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
  const fetcher = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "discord.com") {
      state.discordCalls++;
      const body = JSON.parse(String(init?.body)) as Parameters<typeof embedText>[0];
      assert.deepEqual(body.allowed_mentions, { parse: [] });
      assert.equal(url.searchParams.get("wait"), "true");
      assert.ok(embedText(body).length <= 2000);
      if (state.discordStatus === 200) state.sent.push(embedText(body));
      return new Response("{}", { status: state.discordStatus });
    }
    assert.match(String((init?.headers as Record<string, string>).authorization), /^Bearer .+\..+\..+$/);
    assert.equal(url.pathname, "/v1/apps/6475346701/customerReviews");
    // Apple은 -createdDate 순으로 준다.
    const data = [...state.reviews].sort((a, b) => b.created.localeCompare(a.created)).map((item) => ({
      id: item.id,
      attributes: {
        rating: item.rating, ...(item.title === undefined ? {} : { title: item.title }), body: item.body,
        createdDate: item.created, reviewerNickname: "닉네임", territory: "KOR",
      },
    }));
    return Response.json({ data, links: {} });
  }) as typeof fetch;
  return { env, fetcher, state, db: db.raw, counter };
}

const rows = (db: DatabaseSync) =>
  db.prepare("SELECT review_id, star_rating, sending FROM reviews ORDER BY review_id").all().map((row) => ({ ...row }));

test("reviewRevision은 로컬 상태 파일의 node:crypto 지문과 같다", async () => {
  const local = (created: string, rating: number, title: string | undefined, body: string) =>
    createHash("sha256").update(JSON.stringify([created, rating, title, body])).digest("hex");
  assert.equal(await reviewRevision("2026-09-07T12:28:14-07:00", 5, "제목", "본문 😀"),
    local("2026-09-07T12:28:14-07:00", 5, "제목", "본문 😀"));
  assert.equal(await reviewRevision("2026-09-07T12:28:14-07:00", 3, undefined, "본문"),
    local("2026-09-07T12:28:14-07:00", 3, undefined, "본문"));
});

test("첫 실행은 기준점만 저장하고, 이후 새 리뷰만 한 번 알린다", async () => {
  const f = await fixture();
  f.state.reviews = [review("a"), review("b")];
  assert.deepEqual(await pollReviewWorker(f.env, f.fetcher),
    { reviews: 2, notifications: 0, deferred: 0, baseline: true, skipped: false });
  assert.equal(f.state.sent.length, 0);
  assert.equal(rows(f.db).length, 2);

  f.state.reviews.push(review("ccc", { body: "새 리뷰 내용" }));
  assert.equal((await pollReviewWorker(f.env, f.fetcher)).notifications, 1);
  assert.match(f.state.sent[0]!, /^\[여비 · iOS\] ⭐ 새 사용자 리뷰\n여비 iOS\n/);
  assert.match(f.state.sent[0]!, /새 리뷰 내용/);
  assert.match(f.state.sent[0]!, /스토어: https:\/\/apps\.apple\.com\/app\/id6475346701/);

  assert.equal((await pollReviewWorker(f.env, f.fetcher)).notifications, 0);
  assert.deepEqual(rows(f.db).map((row) => row.sending), [0, 0, 0]);
});

test("로컬 상태 파일로 seed하면 이어받은 첫 실행은 알림을 보내지 않는다", async () => {
  const f = await fixture();
  f.state.reviews = [review("a"), review("b", { title: undefined, rating: 2 })];
  // 로컬 폴러(app-store.ts 이전 구현)가 저장하던 모양 그대로 만든다.
  const localRevision = (item: Review) => createHash("sha256")
    .update(JSON.stringify([item.created, item.rating, item.title, item.body])).digest("hex");
  const key = (id: string) => `${encodeURIComponent("여비 iOS")}|${encodeURIComponent(id)}`;
  const localState = {
    version: 1,
    initializedPackages: { "여비 iOS": true },
    reviews: Object.fromEntries(f.state.reviews.map((item) => [key(item.id), {
      lastModifiedAt: item.created, revision: localRevision(item), starRating: item.rating, text: "x", observedAt: "x",
    }])),
  };
  const { sql, reviews } = seedSql(localState, "여비 iOS", "6475346701");
  assert.equal(reviews, 2);
  f.db.exec(sql);
  assert.deepEqual(await pollReviewWorker(f.env, f.fetcher),
    { reviews: 2, notifications: 0, deferred: 0, baseline: false, skipped: false });
});

test("seed는 기준점이 없거나 revision이 빠진 상태를 거부한다", () => {
  assert.throws(() => seedSql({ version: 1, initializedPackages: {}, reviews: {} }, "여비 iOS", "1"), /기준점/);
  assert.throws(() => seedSql({
    version: 1, initializedPackages: { "여비 iOS": true },
    reviews: { [`${encodeURIComponent("여비 iOS")}|abc`]: { starRating: 5 } },
  }, "여비 iOS", "1"), /revision/);
});

test("내용이 바뀐 리뷰는 수정 알림과 별점 변경을 보낸다", async () => {
  const f = await fixture();
  f.state.reviews = [review("a", { rating: 2 })];
  await pollReviewWorker(f.env, f.fetcher);
  f.state.reviews = [review("a", { rating: 4, body: "고쳐 썼어요" })];
  assert.equal((await pollReviewWorker(f.env, f.fetcher)).notifications, 1);
  assert.match(f.state.sent[0]!, /✏️ 사용자 리뷰 수정/);
  assert.match(f.state.sent[0]!, /별점 변경: 2 → 4/);
});

test("Discord가 4xx로 거절하면 이전 상태로 되돌려 다음 실행에서 같은 종류로 다시 보낸다", async () => {
  const f = await fixture();
  f.state.reviews = [review("a", { rating: 2 })];
  await pollReviewWorker(f.env, f.fetcher);
  f.state.reviews = [review("a", { rating: 4, body: "수정" }), review("bb")];
  // 403처럼 웹훅 전체가 거절되면 실행을 멈춘다.
  f.state.discordStatus = 403;
  await assert.rejects(pollReviewWorker(f.env, f.fetcher), /Discord HTTP 403/);
  // 오래된 리뷰부터 보내므로 "a"(수정)가 먼저 실패한다. 이전 별점과 지문이 그대로 남아야 한다.
  assert.deepEqual(rows(f.db), [{ review_id: "a", star_rating: 2, sending: 0 }]);

  f.state.discordStatus = 200;
  assert.equal((await pollReviewWorker(f.env, f.fetcher)).notifications, 2);
  assert.match(f.state.sent[0]!, /사용자 리뷰 수정[\s\S]*별점 변경: 2 → 4/);
  assert.match(f.state.sent[1]!, /새 사용자 리뷰/);
});

test("새 리뷰가 4xx로 거절되면 행을 지워 다음 실행에서 새 리뷰로 보낸다", async () => {
  const f = await fixture();
  await pollReviewWorker(f.env, f.fetcher);
  f.state.reviews = [review("n")];
  f.state.discordStatus = 400;
  await assert.rejects(pollReviewWorker(f.env, f.fetcher));
  assert.deepEqual(rows(f.db), []);
  f.state.discordStatus = 200;
  assert.equal((await pollReviewWorker(f.env, f.fetcher)).notifications, 1);
  assert.match(f.state.sent[0]!, /새 사용자 리뷰/);
});

test("Discord 5xx는 게시됐을 수 있어 SENDING을 남기고 다시 보내지 않는다", async () => {
  const f = await fixture();
  await pollReviewWorker(f.env, f.fetcher);
  f.state.reviews = [review("n")];
  f.state.discordStatus = 502;
  await assert.rejects(pollReviewWorker(f.env, f.fetcher), /Discord HTTP 502/);
  assert.deepEqual(rows(f.db), [{ review_id: "n", star_rating: 5, sending: 1 }]);
  f.state.discordStatus = 200;
  const calls = f.state.discordCalls;
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (message: string) => { warnings.push(message); };
  try {
    assert.equal((await pollReviewWorker(f.env, f.fetcher)).notifications, 0);
  } finally {
    console.warn = original;
  }
  assert.equal(f.state.discordCalls, calls);
  assert.match(warnings[0]!, /전송 확인 안 된 리뷰\(SENDING\): n/);
  // lease가 해제되어 다음 실행도 돈다.
  assert.equal((await pollReviewWorker(f.env, f.fetcher)).skipped, false);
});

test("한 실행에 알림을 10건까지만 보내고 D1 쿼리 50개 안에서 끝난다", async () => {
  const f = await fixture();
  await pollReviewWorker(f.env, f.fetcher);
  f.state.reviews = Array.from({ length: 15 }, (_, index) =>
    review(`r${String(index).padStart(2, "0")}`, { created: `2026-11-${String(index + 1).padStart(2, "0")}T00:00:00Z` }));
  f.counter.queries = 0;
  const original = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(await pollReviewWorker(f.env, f.fetcher),
      { reviews: 15, notifications: 10, deferred: 5, baseline: false, skipped: false });
  } finally {
    console.warn = original;
  }
  assert.ok(f.counter.queries <= 50, `queries=${f.counter.queries}`);
  // 오래된 것부터 보냈다.
  assert.match(f.state.sent[0]!, /본문 r00/);
  assert.match(f.state.sent[9]!, /본문 r09/);
  assert.equal((await pollReviewWorker(f.env, f.fetcher)).notifications, 5);
  assert.match(f.state.sent[14]!, /본문 r14/);
});

test("다른 실행이 lease를 잡고 있으면 건너뛴다", async () => {
  const f = await fixture();
  await pollReviewWorker(f.env, f.fetcher);
  f.db.prepare("UPDATE review_apps SET lease_until = ?, lease_token = 'other'").run(Date.now() + 60_000);
  f.state.reviews = [review("n")];
  assert.equal((await pollReviewWorker(f.env, f.fetcher)).skipped, true);
  assert.equal(f.state.sent.length, 0);
});

test("2000자를 넘는 리뷰는 본문을 줄여 Discord 한도 안에 보낸다", async () => {
  const f = await fixture();
  await pollReviewWorker(f.env, f.fetcher);
  f.state.reviews = [review("long", { body: "가".repeat(5000) })];
  assert.equal((await pollReviewWorker(f.env, f.fetcher)).notifications, 1);
  assert.ok(f.state.sent[0]!.length <= 2000);
  assert.match(f.state.sent[0]!, /… \(이하 생략\)\n작성: /);
  assert.match(f.state.sent[0]!, /스토어: /);
});

test("설정이 빠지면 조회하지 않고 실패한다", async () => {
  const f = await fixture();
  await assert.rejects(pollReviewWorker({ ...f.env, APP_STORE_ID: "" }, f.fetcher), /설정이 빠졌습니다/);
});

test("웹훅 주소가 잘못되면 SENDING을 기록하기 전에 실패한다", async () => {
  const f = await fixture();
  await pollReviewWorker(f.env, f.fetcher);
  f.state.reviews = [review("n")];
  await assert.rejects(pollReviewWorker({ ...f.env, DISCORD_WEBHOOK_URL: "https://canary.discord.com/api/webhooks/1/x" }, f.fetcher),
    /Invalid Discord endpoint/);
  assert.deepEqual(rows(f.db), []);
});

test("429는 나머지를 다음 실행으로 미루고, 400은 그 리뷰만 되돌린 뒤 다음 리뷰를 보낸다", async () => {
  const f = await fixture();
  await pollReviewWorker(f.env, f.fetcher);
  f.state.reviews = [review("x1", { created: "2026-11-01T00:00:00Z" }), review("x2", { created: "2026-11-02T00:00:00Z" })];
  f.state.discordStatus = 429;
  const original = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(await pollReviewWorker(f.env, f.fetcher),
      { reviews: 2, notifications: 0, deferred: 2, baseline: false, skipped: false });
  } finally {
    console.warn = original;
  }
  assert.deepEqual(rows(f.db), []);

  // 첫 리뷰만 400을 받는 상황
  const fetcher = (async (input: URL | RequestInfo, init?: RequestInit) => {
    if (new URL(String(input)).hostname === "discord.com" && String(init?.body).includes("본문 x1")) {
      return new Response("{}", { status: 400 });
    }
    return f.fetcher(input, init);
  }) as typeof fetch;
  f.state.discordStatus = 200;
  const error = console.error;
  console.error = () => {};
  try {
    await assert.rejects(pollReviewWorker(f.env, fetcher), /1건을 거절했습니다 \(알림 1건 전송\)/);
  } finally {
    console.error = error;
  }
  assert.deepEqual(rows(f.db), [{ review_id: "x2", star_rating: 5, sending: 0 }]);
});

test("seed SQL은 기준점 표시를 리뷰 행 뒤에 넣는다", () => {
  const { sql } = seedSql({
    version: 1, initializedPackages: { "여비 iOS": true },
    reviews: { [`${encodeURIComponent("여비 iOS")}|abc`]: { starRating: 5, revision: "a".repeat(64) } },
  }, "여비 iOS", "1");
  assert.ok(sql.indexOf("INSERT INTO reviews") < sql.indexOf("INSERT INTO review_apps"));
});

test("App Store 번역은 옵트인일 때만 내용만 전송하고 기존 알림과 중복 기준을 유지한다", async () => {
  const f = await fixture();
  await pollReviewWorker(f.env, f.fetcher);
  const requests: string[] = [];
  const fetcher = (async (input: URL | RequestInfo, init?: RequestInit) => {
    if (new URL(String(input)).hostname !== "translation.googleapis.com") return f.fetcher(input, init);
    // Workers의 fetch는 redirect: "error"를 지원하지 않고 요청 전에 TypeError를 던진다.
    if (init?.redirect === "error") throw new TypeError("Invalid redirect value");
    assert.equal((init?.headers as Record<string, string>)["x-goog-api-key"], "synthetic-key");
    const request = JSON.parse(String(init?.body));
    requests.push(request.q);
    assert.deepEqual(request, { q: request.q, target: "ko", format: "text" });
    if (request.q.includes("Service quite slow")) return new Response("{}", { status: 502 });
    if (request.q.includes("키보드")) {
      return Response.json({ data: { translations: [{ detectedSourceLanguage: "ko", translatedText: "한국어 리뷰" }] } });
    }
    return Response.json({ data: { translations: [{ detectedSourceLanguage: "ja", translatedText: "사용하기 편해요." }] } });
  }) as typeof fetch;
  f.state.reviews = [review("old", { title: "Old app", body: "Good so far" })];
  await pollReviewWorker(f.env, fetcher);
  assert.deepEqual(requests, []);
  f.state.reviews.push(
    review("ja", { title: "便利", body: "使いやすい。" }),
    review("kr", { title: "좋아요", body: "쓰기가 편해요." }),
    review("kr-mixed", { title: "Kiku 키보드", body: "쓰기가 편해요." }),
    review("error", { title: "English", body: "Service quite slow." }),
    review("sensitive", { title: "Order details", body: "My contact is me@example.test" }),
  );
  const enabled = { ...f.env, REVIEW_TRANSLATION_API_KEY: "synthetic-key" };
  await pollReviewWorker(enabled, fetcher);
  assert.deepEqual(requests.sort(), ["English\nService quite slow.", "Kiku 키보드\n쓰기가 편해요.", "便利\n使いやすい。"].sort());
  assert.ok(f.state.sent.some((content) => content.includes("원문\n便利\n使いやすい。\n\n한국어 번역\n사용하기 편해요.")));
  for (const title of ["좋아요", "Kiku 키보드", "English", "Order details"]) {
    const msg = f.state.sent.find((content) => content.includes(title))!;
    assert.doesNotMatch(msg, /한국어 번역/);
  }
  assert.equal((await pollReviewWorker(enabled, fetcher)).notifications, 0);
  assert.equal(requests.length, 3);
});
