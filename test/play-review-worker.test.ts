import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { playSeedSql } from "../src/play-review-seed.js";
import { pollPlayReviews, type PlayReviewWorkerEnv } from "../src/play-review-worker.js";
import { FileStateStore } from "../src/state-store.js";
import { GooglePlayClient } from "../src/google-play.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// node:sqlite를 D1 API 모양으로 감싼다. 실제 마이그레이션 SQL을 그대로 적용한다.
async function d1(counter: { requests: number }) {
  const db = new DatabaseSync(":memory:");
  db.exec(await readFile("migrations/0001_ios_reviews.sql", "utf8"));
  db.exec(await readFile("migrations/0002_play_reviews.sql", "utf8"));
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...values: unknown[]) => statement(sql, values),
    async first<T>() { counter.requests++; return (db.prepare(sql).get(...(args as never[])) ?? null) as T | null; },
    async all<T>() { counter.requests++; return { results: db.prepare(sql).all(...(args as never[])) as T[] }; },
    async run() { counter.requests++; return { meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) } }; },
  });
  const database: PlayReviewWorkerEnv["DB"] = {
    prepare: (sql) => statement(sql),
    async batch(statements) {
      counter.requests++;
      db.exec("BEGIN");
      try {
        for (const item of statements) {
          await item.run();
          counter.requests--;
        }
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      return [];
    },
  };
  return { raw: db, database };
}

const keyJson = JSON.stringify({
  type: "service_account",
  client_email: "ping@example.iam.gserviceaccount.com",
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
    .export({ format: "pem", type: "pkcs8" }).toString(),
  token_uri: "https://oauth2.googleapis.com/token",
});

interface Review { id: string; rating: number; text: string; seconds: number; nanos?: number }

function review(id: string, overrides: Partial<Review> = {}): Review {
  return { id, rating: 5, text: `본문 ${id}`, seconds: 1_764_000_000, nanos: 123_456_789, ...overrides };
}

function playPage(reviews: Review[]) {
  return {
    reviews: reviews.map((item) => ({
      reviewId: item.id,
      authorName: "작성자",
      comments: [{
        userComment: {
          text: item.text, starRating: item.rating, reviewerLanguage: "ko", appVersionCode: 10, appVersionName: "1.0",
          lastModified: { seconds: String(item.seconds), ...(item.nanos === undefined ? {} : { nanos: item.nanos }) },
        },
      }],
    })),
  };
}

const YEOBEE = "com.yeobee";
const BANDALART = "com.nexters.bandalart";

function embedText(body: { embeds: [{ title: string; description: string; color: number; footer: { text: string }; url?: string }]; allowed_mentions: unknown }): string {
  assert.equal(body.embeds.length, 1);
  const e = body.embeds[0];
  assert.ok(e.title.length <= 256 && e.description.length <= 4096);
  assert.ok(Number.isInteger(e.color));
  return [e.title, e.footer.text, e.description, ...(e.url ? [`스토어: ${e.url}`] : [])].join("\n");
}

async function fixture() {
  const counter = { requests: 0 };
  const { raw, database } = await d1(counter);
  const state = {
    reviews: { [YEOBEE]: [] as Review[], [BANDALART]: [] as Review[] } as Record<string, Review[]>,
    discordStatus: 200,
    playStatus: { [YEOBEE]: 200, [BANDALART]: 200 } as Record<string, number>,
    sent: [] as { channel: string; content: string }[],
    discordCalls: 0,
  };
  const env: PlayReviewWorkerEnv = {
    DB: database,
    PLAY_APPS: JSON.stringify([
      { packageName: YEOBEE, secretPrefix: "YEOBEE" },
      { packageName: BANDALART, secretPrefix: "BANDALART" },
    ]),
    YEOBEE_GOOGLE_SERVICE_ACCOUNT_JSON: keyJson,
    YEOBEE_DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/yeobee",
    BANDALART_GOOGLE_SERVICE_ACCOUNT_JSON: keyJson,
    BANDALART_DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/2/bandalart",
  };
  const fetcher = (async (input: URL | RequestInfo, init?: RequestInit) => {
    counter.requests++;
    const url = new URL(String(input));
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "ya29.test" });
    if (url.hostname === "discord.com") {
      state.discordCalls++;
      const body = JSON.parse(String(init?.body)) as Parameters<typeof embedText>[0];
      assert.deepEqual(body.allowed_mentions, { parse: [] });
      assert.equal(url.searchParams.get("wait"), "true");
      assert.ok(embedText(body).length <= 2000);
      if (state.discordStatus === 200) state.sent.push({ channel: url.pathname.split("/").pop()!, content: embedText(body) });
      return new Response("{}", { status: state.discordStatus });
    }
    assert.equal(url.hostname, "androidpublisher.googleapis.com");
    assert.equal((init?.headers as Record<string, string>).authorization, "Bearer ya29.test");
    const packageName = decodeURIComponent(url.pathname.split("/")[4]!);
    if (state.playStatus[packageName] !== 200) return new Response("{}", { status: state.playStatus[packageName] });
    return Response.json(playPage(state.reviews[packageName]!));
  }) as typeof fetch;
  return { env, fetcher, state, db: raw, counter };
}

const rows = (db: DatabaseSync) =>
  db.prepare("SELECT package_name, review_id, star_rating, sending FROM play_reviews ORDER BY package_name, review_id")
    .all().map((row) => ({ ...row }));

async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const { warn, error, log } = console;
  console.warn = () => {}; console.error = () => {}; console.log = () => {};
  try { return await run(); } finally { Object.assign(console, { warn, error, log }); }
}

const poll = (f: Awaited<ReturnType<typeof fixture>>, fetcher = f.fetcher) => quietly(() => pollPlayReviews(f.env, fetcher));

test("첫 실행은 두 앱 모두 기준점만 저장하고, 이후 새 리뷰만 앱별 채널로 한 번 알린다", async () => {
  const f = await fixture();
  f.state.reviews[YEOBEE] = [review("a"), review("b")];
  const first = await poll(f);
  assert.deepEqual(first.map((r) => [r.packageName, r.baseline, r.notifications]), [[YEOBEE, true, 0], [BANDALART, true, 0]]);
  assert.equal(f.state.sent.length, 0);
  assert.equal(rows(f.db).length, 2);

  f.state.reviews[YEOBEE]!.push(review("c", { text: "새 리뷰 내용", seconds: 1_764_000_100 }));
  f.state.reviews[BANDALART] = [review("z", { rating: 1 })];
  const second = await poll(f);
  assert.deepEqual(second.map((r) => r.notifications), [1, 1]);
  assert.equal(f.state.sent[0]!.channel, "yeobee");
  assert.match(f.state.sent[0]!.content, /^\[여비 · Android\] ⭐ 새 사용자 리뷰\ncom\.yeobee\n/);
  assert.match(f.state.sent[0]!.content, /새 리뷰 내용/);
  assert.match(f.state.sent[0]!.content, /스토어: https:\/\/play\.google\.com\/store\/apps\/details\?id=com\.yeobee/);
  assert.equal(f.state.sent[1]!.channel, "bandalart");
  assert.match(f.state.sent[1]!.content, /^\[반다라트 · Android\]/);

  assert.deepEqual((await poll(f)).map((r) => r.notifications), [0, 0]);
  assert.ok(rows(f.db).every((row) => row.sending === 0));
});

test("로컬 저장 형식(GooglePlayClient 파싱 + FileStateStore)으로 seed하면 이어받은 첫 실행은 알림을 보내지 않는다", async () => {
  const f = await fixture();
  f.state.reviews[YEOBEE] = [review("gp:AOqp'TO-1", { rating: 2 }), review("uuid-2", { nanos: undefined })];
  // 실제 로컬 경로(GooglePlayClient + FileStateStore)로 상태 파일을 만든다.
  const dir = await mkdtemp(join(tmpdir(), "play-seed-"));
  const store = new FileStateStore(join(dir, "state.json"));
  const client = new GooglePlayClient(async () => playPage(f.state.reviews[YEOBEE]!));
  for (const item of await client.listReviews(YEOBEE)) store.set(item);
  store.markPackageInitialized(YEOBEE);
  await store.save();
  const localState = JSON.parse(await readFile(join(dir, "state.json"), "utf8"));

  const { sql, reviews } = playSeedSql(localState, YEOBEE);
  assert.equal(reviews, 2);
  f.db.exec(sql);
  f.db.exec(playSeedSql({ version: 1, initializedPackages: { [BANDALART]: true }, reviews: {} }, BANDALART).sql);
  const result = await poll(f);
  assert.deepEqual(result.map((r) => [r.baseline, r.notifications]), [[false, 0], [false, 0]]);
  assert.equal(f.state.discordCalls, 0);
});

test("seed는 기준점이 없거나 지문이 이상한 상태를 거부하고, 기준점 표시를 리뷰 행 뒤에 넣는다", () => {
  assert.throws(() => playSeedSql({ version: 1, initializedPackages: {}, reviews: {} }, YEOBEE), /기준점/);
  assert.throws(() => playSeedSql({
    version: 1, initializedPackages: { [YEOBEE]: true },
    reviews: { [`${YEOBEE}|abc`]: { starRating: 5, lastModifiedAt: "2026-09-01T07:25:55Z" } },
  }, YEOBEE), /lastModifiedAt/);
  const { sql } = playSeedSql({
    version: 1, initializedPackages: { [YEOBEE]: true },
    reviews: { [`${YEOBEE}|abc`]: { starRating: 5, lastModifiedAt: "2026-09-01T07:25:55.604Z" } },
  }, YEOBEE);
  assert.ok(sql.indexOf("INSERT INTO play_reviews") < sql.indexOf("INSERT INTO play_review_apps"));
});

test("수정된 리뷰는 수정 알림과 별점 변경을 보낸다", async () => {
  const f = await fixture();
  f.state.reviews[YEOBEE] = [review("a", { rating: 2 })];
  await poll(f);
  f.state.reviews[YEOBEE] = [review("a", { rating: 4, text: "고쳐 썼어요", seconds: 1_764_000_500 })];
  assert.equal((await poll(f))[0]!.notifications, 1);
  assert.match(f.state.sent[0]!.content, /✏️ 사용자 리뷰 수정/);
  assert.match(f.state.sent[0]!.content, /별점 변경: 2 → 4/);
});

test("수정 리뷰가 Discord 403으로 거절되면 이전 지문·별점으로 되돌리고 앱을 멈춘 뒤, 다음 실행에서 수정 알림으로 다시 보낸다", async () => {
  const f = await fixture();
  f.state.reviews[YEOBEE] = [review("a", { rating: 2 })];
  await poll(f);
  f.state.reviews[YEOBEE] = [review("a", { rating: 4, seconds: 1_764_000_500 }), review("bb", { seconds: 1_764_000_600 })];
  f.state.discordStatus = 403;
  await assert.rejects(poll(f), /Discord HTTP 403/);
  assert.deepEqual(rows(f.db), [{ package_name: YEOBEE, review_id: "a", star_rating: 2, sending: 0 }]);

  f.state.discordStatus = 200;
  assert.equal((await poll(f))[0]!.notifications, 2);
  assert.match(f.state.sent[0]!.content, /사용자 리뷰 수정[\s\S]*별점 변경: 2 → 4/);
  assert.match(f.state.sent[1]!.content, /새 사용자 리뷰/);
});

test("Discord 5xx는 게시됐을 수 있어 SENDING을 남기고 다시 보내지 않는다", async () => {
  const f = await fixture();
  await poll(f);
  f.state.reviews[YEOBEE] = [review("n")];
  f.state.discordStatus = 502;
  await assert.rejects(poll(f), /Discord HTTP 502/);
  assert.deepEqual(rows(f.db), [{ package_name: YEOBEE, review_id: "n", star_rating: 5, sending: 1 }]);
  f.state.discordStatus = 200;
  const calls = f.state.discordCalls;
  const warnings: string[] = [];
  const { warn, log } = console;
  console.warn = (message: string) => { warnings.push(message); };
  console.log = () => {};
  try {
    assert.equal((await pollPlayReviews(f.env, f.fetcher))[0]!.notifications, 0);
  } finally {
    Object.assign(console, { warn, log });
  }
  assert.equal(f.state.discordCalls, calls);
  assert.match(warnings[0]!, /전송 확인 안 된 리뷰\(SENDING\): n/);
  assert.equal((await poll(f))[0]!.skipped, false);
});

test("한 앱의 Google 오류가 다른 앱 알림을 막지 않는다", async () => {
  const f = await fixture();
  await poll(f);
  f.state.reviews[BANDALART] = [review("z")];
  f.state.playStatus[YEOBEE] = 503;
  await assert.rejects(poll(f), /1개 앱 실패 \(com\.yeobee: Google Play 리뷰 조회 실패: HTTP 503\)/);
  assert.equal(f.state.sent.length, 1);
  assert.equal(f.state.sent[0]!.channel, "bandalart");
  // 실패한 앱의 lease도 풀려 다음 실행이 처리한다.
  f.state.playStatus[YEOBEE] = 200;
  assert.deepEqual((await poll(f)).map((r) => r.skipped), [false, false]);
});

test("알림이 많아도 실행당 요청 50개 안에서 끝나고, 뒤 앱 몫을 남기며, 남은 알림은 다음 실행이 보낸다", async () => {
  const f = await fixture();
  await poll(f);
  f.state.reviews[YEOBEE] = Array.from({ length: 15 }, (_, index) =>
    review(`r${String(index).padStart(2, "0")}`, { seconds: 1_764_000_000 + index }));
  f.state.reviews[BANDALART] = [review("z")];
  f.counter.requests = 0;
  const first = await poll(f);
  assert.ok(f.counter.requests <= 50, `requests=${f.counter.requests}`);
  assert.equal(first[1]!.notifications, 1, "뒤 앱도 처리한다");
  assert.equal(first[0]!.notifications + first[0]!.deferred, 15);
  assert.ok(first[0]!.deferred > 0);
  assert.match(f.state.sent[0]!.content, /본문 r00/);

  let total = first[0]!.notifications;
  for (let run = 0; run < 3 && total < 15; run++) {
    f.counter.requests = 0;
    total += (await poll(f))[0]!.notifications;
    assert.ok(f.counter.requests <= 50, `requests=${f.counter.requests}`);
  }
  assert.equal(total, 15);
  const yeobee = f.state.sent.filter((item) => item.channel === "yeobee").map((item) => item.content.match(/본문 (r\d+)/)![1]);
  assert.deepEqual(yeobee, Array.from({ length: 15 }, (_, index) => `r${String(index).padStart(2, "0")}`));
});

test("다른 실행이 lease를 잡고 있으면 그 앱만 건너뛴다", async () => {
  const f = await fixture();
  await poll(f);
  f.db.prepare("UPDATE play_review_apps SET lease_until = ?, lease_token = 'other' WHERE package_name = ?")
    .run(Date.now() + 60_000, YEOBEE);
  f.state.reviews[YEOBEE] = [review("n")];
  f.state.reviews[BANDALART] = [review("m")];
  const result = await poll(f);
  assert.deepEqual(result.map((r) => r.skipped), [true, false]);
  assert.deepEqual(f.state.sent.map((item) => item.channel), ["bandalart"]);
});

test("429는 나머지를 다음 실행으로 미루고, 400은 그 리뷰만 되돌린 뒤 다음 리뷰를 보낸다", async () => {
  const f = await fixture();
  await poll(f);
  f.state.reviews[YEOBEE] = [review("x1", { seconds: 1_764_000_001 }), review("x2", { seconds: 1_764_000_002 })];
  f.state.discordStatus = 429;
  assert.deepEqual((await poll(f))[0], {
    packageName: YEOBEE, reviews: 2, notifications: 0, deferred: 2, baseline: false, skipped: false,
  });
  assert.deepEqual(rows(f.db), []);

  const fetcher = (async (input: URL | RequestInfo, init?: RequestInit) => {
    if (new URL(String(input)).hostname === "discord.com" && String(init?.body).includes("본문 x1")) {
      f.counter.requests++;
      return new Response("{}", { status: 400 });
    }
    return f.fetcher(input, init);
  }) as typeof fetch;
  f.state.discordStatus = 200;
  await assert.rejects(poll(f, fetcher), /1건을 거절했습니다 \(알림 1건 전송\)/);
  assert.deepEqual(rows(f.db), [{ package_name: YEOBEE, review_id: "x2", star_rating: 5, sending: 0 }]);
});

test("2000자를 넘는 리뷰는 본문을 줄여 Discord 한도 안에 보낸다", async () => {
  const f = await fixture();
  await poll(f);
  f.state.reviews[YEOBEE] = [review("long", { text: "가".repeat(5000) })];
  assert.equal((await poll(f))[0]!.notifications, 1);
  assert.ok(f.state.sent[0]!.content.length <= 2000);
  assert.match(f.state.sent[0]!.content, /… \(이하 생략\)\n작성\/수정: /);
});

test("PLAY_APPS가 비면 조회하지 않고 실패한다", async () => {
  const f = await fixture();
  await assert.rejects(poll({ ...f, env: { ...f.env, PLAY_APPS: "[]" } }), /앱이 하나 이상/);
  assert.equal(f.counter.requests, 0);
});

test("한 앱의 비밀값이 빠져도 다른 앱은 처리한다", async () => {
  const f = await fixture();
  await poll(f);
  f.state.reviews[YEOBEE] = [review("n")];
  await assert.rejects(poll({ ...f, env: { ...f.env, BANDALART_DISCORD_WEBHOOK_URL: "" } }), /BANDALART_\*/);
  assert.deepEqual(f.state.sent.map((item) => item.channel), ["yeobee"]);
});

test("새 리뷰가 4xx로 거절되면 행을 지워 다음 실행에서 새 리뷰로 보낸다", async () => {
  const f = await fixture();
  await poll(f);
  f.state.reviews[YEOBEE] = [review("n")];
  f.state.discordStatus = 403;
  await assert.rejects(poll(f), /Discord HTTP 403/);
  assert.deepEqual(rows(f.db), []);
  f.state.discordStatus = 200;
  assert.equal((await poll(f))[0]!.notifications, 1);
  assert.match(f.state.sent[0]!.content, /새 사용자 리뷰/);
});

test("페이지 경계가 밀려 같은 리뷰가 두 쪽에 와도 한 번만 보낸다", async () => {
  const f = await fixture();
  await poll(f);
  const fetcher = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "androidpublisher.googleapis.com" && url.pathname.includes(YEOBEE)) {
      f.counter.requests++;
      if (!url.searchParams.get("token")) {
        return Response.json({ ...playPage([review("p1"), review("dup")]), tokenPagination: { nextPageToken: "2" } });
      }
      return Response.json(playPage([review("dup")]));
    }
    return f.fetcher(input, init);
  }) as typeof fetch;
  assert.equal((await poll(f, fetcher))[0]!.notifications, 2);
  assert.deepEqual(f.state.sent.map((item) => item.content.match(/본문 (\w+)/)![1]).sort(), ["dup", "p1"]);
  assert.equal((await poll(f, fetcher))[0]!.notifications, 0);
});

test("Discord 타임아웃·네트워크 오류는 SENDING을 남기고 다시 보내지 않는다", async () => {
  const f = await fixture();
  await poll(f);
  f.state.reviews[YEOBEE] = [review("n")];
  const fetcher = (async (input: URL | RequestInfo, init?: RequestInit) => {
    if (new URL(String(input)).hostname === "discord.com") {
      f.counter.requests++;
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    return f.fetcher(input, init);
  }) as typeof fetch;
  await assert.rejects(poll(f, fetcher), /timeout/);
  assert.deepEqual(rows(f.db), [{ package_name: YEOBEE, review_id: "n", star_rating: 5, sending: 1 }]);
  assert.equal((await poll(f))[0]!.notifications, 0);
  assert.equal(f.state.discordCalls, 0);
});

test("웹훅 주소가 잘못된 앱은 SENDING을 기록하기 전에 실패한다", async () => {
  const f = await fixture();
  await poll(f);
  f.state.reviews[YEOBEE] = [review("n")];
  await assert.rejects(poll({ ...f, env: { ...f.env, YEOBEE_DISCORD_WEBHOOK_URL: "https://canary.discord.com/api/webhooks/1/x" } }),
    /Invalid Discord endpoint/);
  assert.deepEqual(rows(f.db), []);
});

test("fetch는 POST /<packageName>으로 그 앱만 처리하고, 다른 앱 비밀값이 빠져도 영향받지 않는다", async () => {
  const f = await fixture();
  const worker = (await import("../src/play-review-worker.js")).default;
  const env = { ...f.env, BANDALART_DISCORD_WEBHOOK_URL: "" };
  const original = globalThis.fetch;
  globalThis.fetch = f.fetcher;
  try {
    const get = await worker.fetch(new Request("https://internal/com.yeobee"), env);
    assert.equal(get.status, 405);
    const ok = await quietly(() => worker.fetch(new Request("https://internal/com.yeobee", { method: "POST" }), env));
    assert.equal(ok.status, 200);
    assert.deepEqual(f.db.prepare("SELECT package_name FROM play_review_apps").all().map((row) => row.package_name), [YEOBEE]);
    const missing = await quietly(() => worker.fetch(new Request("https://internal/com.nexters.bandalart", { method: "POST" }), env));
    assert.equal(missing.status, 500);
    assert.match(await missing.text(), /BANDALART_\*/);
    const unknown = await quietly(() => worker.fetch(new Request("https://internal/com.other", { method: "POST" }), env));
    assert.equal(unknown.status, 500);
  } finally {
    globalThis.fetch = original;
  }
});

test("Play는 발송할 외국어 리뷰만 번역하여 원문과 함께 한 번 보내고, 한국어·오류·수정 경쟁은 원문만 보낸다", async () => {
  const f = await fixture();
  const english = review("en", { text: "Love this keyboard!" });
  const japanese = review("ja", { text: "とても使いやすいです。" });
  const mixed = review("mixed", { text: "Ótimo 키보드, really useful!" });
  const korean = review("ko", { text: "쓰기 좋아요." });
  const failed = review("failure", { text: "Me gusta esta app." });
  const stale = review("stale", { text: "A working keyboard." });
  f.state.reviews[YEOBEE] = [review("already-seen", { text: "Old review" })];
  await poll(f);
  f.state.reviews[YEOBEE]!.push(english, japanese, mixed, korean, failed, stale);
  const samples = new Map([
    ["en", { review: english, translated: "이 키보드가 정말 좋아요!" }],
    ["ja", { review: japanese, translated: "아주 쓰기 편해요." }],
    ["mixed", { review: mixed, translated: "훌륭하고 정말 유용한 키보드예요!" }],
    ["ko", { review: korean, translated: null }],
    ["stale", { review: { ...stale, seconds: stale.seconds + 2 }, translated: "잘 작동하는 키보드예요." }],
  ]);
  const translationCalls: string[] = [];
  const fetcher = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    if (!url.searchParams.has("translationLanguage")) return f.fetcher(input, init);
    // Workers의 fetch는 redirect: "error"를 지원하지 않고 요청 전에 TypeError를 던진다.
    if (init?.redirect === "error") throw new TypeError("Invalid redirect value");
    assert.equal(url.searchParams.get("translationLanguage"), "ko");
    assert.equal(url.hostname, "androidpublisher.googleapis.com");
    assert.equal((init?.headers as Record<string, string>).authorization, "Bearer ya29.test");
    assert.equal(init?.body, undefined);
    f.counter.requests++;
    const id = url.pathname.split("/").pop()!;
    translationCalls.push(id);
    const sample = samples.get(id);
    if (!sample) return new Response("{}", { status: 503 });
    const [body] = playPage([sample.review]).reviews;
    if (sample.translated) {
      const user = body!.comments[0]!.userComment;
      Object.assign(user, { originalText: user.text, text: sample.translated });
    }
    return Response.json(body);
  }) as typeof fetch;

  assert.equal((await poll(f, fetcher))[0]!.notifications, 6);
  for (const item of [english, japanese, mixed]) {
    const translated = samples.get(item.id)!.translated!;
    assert.ok(f.state.sent.some(({ content }) => content.includes(`원문\n${item.text}\n\n한국어 번역\n${translated}`)));
  }
  for (const item of [korean, failed, stale]) {
    const msg = f.state.sent.find(({ content }) => content.includes(item.text))!.content;
    assert.doesNotMatch(msg, /한국어 번역/);
  }
  assert.equal((await poll(f, fetcher))[0]!.notifications, 0);
  assert.deepEqual(translationCalls.sort(), ["en", "failure", "ja", "ko", "mixed", "stale"]);
});
