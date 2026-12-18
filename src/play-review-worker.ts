import type { ReviewObservation } from "./domain/review.js";
import { googleAccessToken, parseServiceAccount } from "./google-jwt.js";
import { listPlayReviews, translatePlayReview, type ReviewListResponse } from "./google-play-reviews.js";
import { formatMessage } from "./review-message.js";

// 로컬 `watch`(src/cli.ts + src/poller.ts, launchd)를 Cron Trigger와 D1로 옮긴 것이다.
// 무료 플랜은 계정당 Cron Trigger가 5개뿐이라 이 Worker에는 Cron이 없다. 스케줄러 Worker가 Service Binding으로
// 앱마다 한 번씩 호출한다. pollPlayReviews는 앱을 지정하지 않으면 PLAY_APPS 전체를 차례로 처리한다(테스트용).
// 상태 파일 대신 D1의 play_review_apps(기준점 저장 여부, 앱별 lease)와 play_reviews(리뷰별 내용 지문)를 쓴다.
// Google Play에는 리뷰 웹훅이 없어 Cron으로만 조회한다.

interface Statement {
  bind(...values: unknown[]): Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
}

interface Database {
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<unknown[]>;
}

export interface PlayReviewWorkerEnv {
  DB: Database;
  /**
   * 처리할 앱 목록 JSON. 예: [{"packageName":"com.yeobee","secretPrefix":"YEOBEE"}]
   * 앱마다 비밀값 `<secretPrefix>_GOOGLE_SERVICE_ACCOUNT_JSON`, `<secretPrefix>_DISCORD_WEBHOOK_URL`을 읽는다.
   */
  PLAY_APPS: string;
  [secret: string]: unknown;
}

interface PlayApp {
  packageName: string;
  /** 비밀값이 없으면 undefined. 앱별 처리 안에서 검사해 다른 앱을 막지 않는다. */
  serviceAccountJson: string | undefined;
  discordWebhookUrl: string | undefined;
  secretPrefix: string;
}

export interface AppPollResult {
  packageName: string;
  reviews: number;
  notifications: number;
  /** 실행당 한도에 걸려 다음 실행으로 미룬 알림 수 */
  deferred: number;
  baseline: boolean;
  skipped: boolean;
}

interface StoredRow {
  review_id: string;
  revision: string;
  star_rating: number;
  sending: number;
}

const SCOPE = "https://www.googleapis.com/auth/androidpublisher";
const REQUEST_TIMEOUT_MS = 15_000;
const LEASE_MS = 120_000;
const DISCORD_MAX_LENGTH = 2000;
// 무료 플랜은 실행당 하위 요청(fetch) 50개, D1 쿼리 50개다. 둘이 따로 세어지는지 문서가 분명하지 않아 합쳐서 센다.
const REQUEST_BUDGET = 50;
// 앱 하나를 알림 없이 처리하는 데 드는 요청: 기준점 확인, 토큰, lease 획득, 목록 1쪽, 저장 행 조회, lease 해제
const APP_FIXED_COST = 6;
// 알림 1건: lease 연장, SENDING 기록, Discord, 확정(또는 되돌리기)
const SEND_COST = 4;
const PACKAGE_NAME = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const SECRET_PREFIX = /^[A-Z][A-Z0-9_]{0,30}$/;

/** 한 실행에서 쓰는 요청 수. 한도를 넘기 전에 멈춰, 보내는 도중 한도 오류로 끊기는 일을 막는다. */
class RequestBudget {
  used = 0;
  take(): void {
    if (this.used >= REQUEST_BUDGET) throw new Error(`실행당 요청 한도(${REQUEST_BUDGET})에 닿았습니다.`);
    this.used++;
  }
  get remaining(): number {
    return REQUEST_BUDGET - this.used;
  }
}

export function parsePlayApps(env: PlayReviewWorkerEnv, onlyPackage?: string): PlayApp[] {
  let raw: unknown;
  try {
    raw = JSON.parse(env.PLAY_APPS ?? "");
  } catch {
    throw new Error("PLAY_APPS가 JSON이 아닙니다.");
  }
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("PLAY_APPS에 앱이 하나 이상 필요합니다.");
  const entries = onlyPackage === undefined ? raw
    : raw.filter((value) => (value as { packageName?: unknown } | null)?.packageName === onlyPackage);
  if (entries.length === 0) throw new Error(`PLAY_APPS에 ${onlyPackage}이 없습니다.`);
  const apps = entries.map((value, index) => {
    const item = (value ?? {}) as Record<string, unknown>;
    if (typeof item.packageName !== "string" || !PACKAGE_NAME.test(item.packageName)) {
      throw new Error(`PLAY_APPS[${index}].packageName이 올바르지 않습니다.`);
    }
    if (typeof item.secretPrefix !== "string" || !SECRET_PREFIX.test(item.secretPrefix)) {
      throw new Error(`PLAY_APPS[${index}].secretPrefix가 올바르지 않습니다.`);
    }
    const secret = (name: string) => {
      const value = env[`${item.secretPrefix}_${name}`];
      return typeof value === "string" && value ? value : undefined;
    };
    return {
      packageName: item.packageName,
      secretPrefix: item.secretPrefix,
      serviceAccountJson: secret("GOOGLE_SERVICE_ACCOUNT_JSON"),
      discordWebhookUrl: secret("DISCORD_WEBHOOK_URL"),
    };
  });
  if (new Set(apps.map((app) => app.packageName)).size !== apps.length) {
    throw new Error("PLAY_APPS의 packageName이 중복됩니다.");
  }
  return apps;
}

/**
 * 모든 앱을 차례로 처리한다. 한 앱의 실패가 다른 앱을 막지 않게 앱마다 오류를 모으고, 끝에 한꺼번에 던진다.
 * 던질 때도 성공한 앱의 결과는 로그로 남는다.
 */
export async function pollPlayReviews(
  env: PlayReviewWorkerEnv, fetcher: typeof fetch = fetch, onlyPackage?: string,
): Promise<AppPollResult[]> {
  if (!env.DB) throw new Error("Play 리뷰 Worker 설정이 빠졌습니다(DB).");
  // onlyPackage를 주면 그 앱 설정만 읽어, 다른 앱 비밀값 오류가 이 앱을 막지 않는다.
  const apps = parsePlayApps(env, onlyPackage);
  const budget = new RequestBudget();
  const db = meteredDatabase(env.DB, budget);
  const meteredFetch = ((input: URL | RequestInfo, init?: RequestInit) => {
    budget.take();
    return fetcher(input, init);
  }) as typeof fetch;

  const results: AppPollResult[] = [];
  const failures: string[] = [];
  for (const [index, app] of apps.entries()) {
    // 뒤에 남은 앱이 조회하고 알림을 1건 이상 보낼 수 있게 그 몫을 남겨 둔다.
    const reserveForLater = (APP_FIXED_COST + SEND_COST) * (apps.length - index - 1);
    try {
      results.push(await pollApp(app, db, meteredFetch, budget, reserveForLater));
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown";
      console.error(`${app.packageName} 리뷰 처리 실패: ${message}`);
      failures.push(`${app.packageName}: ${message}`);
    }
  }
  for (const r of results) {
    console.log(`${r.packageName} reviews=${r.reviews} notifications=${r.notifications} deferred=${r.deferred} baseline=${r.baseline} skipped=${r.skipped}`);
  }
  if (failures.length > 0) throw new Error(`Play 리뷰 ${failures.length}개 앱 실패 (${failures.join("; ")})`);
  return results;
}

async function pollApp(
  app: PlayApp, db: Database, fetcher: typeof fetch, budget: RequestBudget, reserveForLater: number,
): Promise<AppPollResult> {
  const packageName = app.packageName;
  // 웹훅 주소·서비스 계정 오류는 SENDING 기록 전에 걸러야 한다. 기록 뒤에 실패하면 게시되지 않은 알림이 SENDING으로 묻힌다.
  if (!app.serviceAccountJson || !app.discordWebhookUrl) {
    throw new Error(`${packageName} 비밀값(${app.secretPrefix}_*)이 빠졌습니다.`);
  }
  const discordUrl = discordEndpoint(app.discordWebhookUrl);
  const account = parseServiceAccount(app.serviceAccountJson);
  const result: AppPollResult = {
    packageName, reviews: 0, notifications: 0, deferred: 0, baseline: false, skipped: false,
  };

  const initialized = await db.prepare("SELECT package_name FROM play_review_apps WHERE package_name = ?")
    .bind(packageName).first<{ package_name: string }>();
  const token = await googleAccessToken(account, SCOPE, fetcher);
  const list = () => listPlayReviews(packageName, async (url) => {
    const response = await fetcher(url, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Google Play 리뷰 조회 실패: HTTP ${response.status}`);
    return await response.json() as ReviewListResponse;
  });

  if (!initialized) {
    // 첫 실행은 지금 있는 리뷰를 기준점으로만 저장하고 보내지 않는다(로컬과 같다).
    // 리뷰마다 INSERT하면 쿼리 한도를 넘으므로 JSON 한 번으로 넣는다.
    const reviews = await list();
    const rows = reviews.map((review) => ({ id: review.reviewId, revision: revisionOf(review), star: review.starRating }));
    await db.batch([
      db.prepare(
        `INSERT OR IGNORE INTO play_reviews (package_name, review_id, revision, star_rating)
         SELECT ?, json_extract(value, '$.id'), json_extract(value, '$.revision'), json_extract(value, '$.star')
         FROM json_each(?)`,
      ).bind(packageName, JSON.stringify(rows)),
      db.prepare("INSERT OR IGNORE INTO play_review_apps (package_name) VALUES (?)").bind(packageName),
    ]);
    return { ...result, reviews: reviews.length, baseline: true };
  }

  // 실행이 겹치면(수동 실행, 지연된 Cron) 같은 리뷰를 두 번 보낸다. lease를 못 잡으면 다른 실행에 맡긴다.
  const leaseToken = crypto.randomUUID();
  const now = Date.now();
  const claimed = await db.prepare(
    "UPDATE play_review_apps SET lease_until = ?, lease_token = ? WHERE package_name = ? AND lease_until < ?",
  ).bind(now + LEASE_MS, leaseToken, packageName, now).run();
  if (claimed.meta.changes === 0) return { ...result, skipped: true };
  try {
    const reviews = await list();
    result.reviews = reviews.length;
    const stored = await db.prepare(
      "SELECT review_id, revision, star_rating, sending FROM play_reviews WHERE package_name = ?",
    ).bind(packageName).all<StoredRow>();
    const previousById = new Map(stored.results.map((row) => [row.review_id, row]));
    // SENDING이 남아 있으면 이전 실행이 Discord 응답을 확인하지 못했다. 알림이 빠졌을 수 있다.
    const stuck = stored.results.filter((row) => row.sending === 1).map((row) => row.review_id);
    if (stuck.length > 0) console.warn(`${packageName} 전송 확인 안 된 리뷰(SENDING): ${stuck.join(", ")}`);

    // 오래된 리뷰부터 보낸다. 같은 내용 지문이면 SENDING이어도 다시 보내지 않는다.
    // 페이지를 넘기는 사이 새 리뷰가 들어오면 같은 리뷰가 두 쪽에 걸쳐 올 수 있다. 그대로 두면 두 번 보낸다.
    const pending = latestPerReview(reviews)
      .filter((review) => previousById.get(review.reviewId)?.revision !== revisionOf(review))
      .sort((a, b) => a.lastModifiedAt.localeCompare(b.lastModifiedAt) || a.reviewId.localeCompare(b.reviewId));

    const rejected: DiscordRejected[] = [];
    for (const [index, review] of pending.entries()) {
      // 알림 1건과 lease 해제, 뒤 앱 몫이 남아 있을 때만 시작한다. 보내는 도중 한도에 닿으면 SENDING이 남는다.
      if (budget.remaining < SEND_COST + 1 + reserveForLater) {
        result.deferred = pending.length - index;
        console.warn(`${packageName} 알림 ${result.deferred}건은 실행당 요청 한도 때문에 다음 실행으로 미룹니다.`);
        break;
      }
      // 실행이 길어져 lease가 만료되면 다른 실행이 같은 리뷰를 보낼 수 있다. 보내기 전마다 연장하고, 뺏겼으면 멈춘다.
      const renewed = await db.prepare(
        "UPDATE play_review_apps SET lease_until = ? WHERE package_name = ? AND lease_token = ?",
      ).bind(Date.now() + LEASE_MS, packageName, leaseToken).run();
      if (renewed.meta.changes === 0) {
        result.deferred = pending.length - index;
        console.warn(`${packageName} lease를 잃어 알림 ${result.deferred}건을 다음 실행으로 넘깁니다.`);
        break;
      }
      try {
        // 이미 lease 연장을 썼으므로 남은 3회 전송 + lease 해제와 뒤 앱 몫을 우선한다.
        const korean = budget.remaining >= SEND_COST + 1 + reserveForLater
          ? await translatePlayReview(review, token, fetcher)
          : undefined;
        await sendOnce(db, packageName, review, previousById.get(review.reviewId) ?? null, discordUrl, fetcher, korean);
        result.notifications++;
      } catch (error) {
        if (!(error instanceof DiscordRejected)) throw error;
        // 429는 웹훅 전체 속도 제한이다. 나머지는 다음 실행에 넘긴다(중복은 생기지 않는다).
        if (error.status === 429) {
          result.deferred = pending.length - index;
          console.warn(`${packageName} Discord 429: 알림 ${result.deferred}건을 다음 실행으로 미룹니다.`);
          break;
        }
        // 400·413은 이 메시지만의 문제일 수 있어, 그 리뷰만 되돌리고 다음 리뷰로 넘어간다.
        // 그래야 한 리뷰가 뒤 리뷰 알림을 영구히 막지 않는다. 401·403·404 등은 웹훅 전체 문제라 멈춘다.
        if (error.status === 400 || error.status === 413) {
          console.error(`${packageName} 리뷰 ${review.reviewId} Discord 거절: HTTP ${error.status}`);
          rejected.push(error);
          continue;
        }
        throw error;
      }
    }
    if (rejected.length > 0) {
      throw new Error(`Discord가 리뷰 알림 ${rejected.length}건을 거절했습니다 (알림 ${result.notifications}건 전송)`);
    }
    return result;
  } finally {
    // 해제에 실패해도 원래 오류를 덮지 않는다. 남은 lease는 LEASE_MS 뒤 만료된다.
    try {
      await db.prepare(
        "UPDATE play_review_apps SET lease_until = 0, lease_token = '' WHERE package_name = ? AND lease_token = ?",
      ).bind(packageName, leaseToken).run();
    } catch (error) {
      console.error(`${packageName} lease 해제 실패`, error instanceof Error ? error.message : "unknown");
    }
  }
}

/** reviewId마다 가장 최근에 수정된 것 하나만 남긴다. */
function latestPerReview(reviews: ReviewObservation[]): ReviewObservation[] {
  const byId = new Map<string, ReviewObservation>();
  for (const review of reviews) {
    const seen = byId.get(review.reviewId);
    if (!seen || review.lastModifiedAt > seen.lastModifiedAt) byId.set(review.reviewId, review);
  }
  return [...byId.values()];
}

/** 로컬 poller.ts와 같은 지문. Play 리뷰에는 revision이 없어 lastModifiedAt을 쓴다. */
function revisionOf(review: ReviewObservation): string {
  return review.revision ?? review.lastModifiedAt;
}

async function sendOnce(
  db: Database, packageName: string, review: ReviewObservation, previous: StoredRow | null,
  discordUrl: URL, fetcher: typeof fetch, korean?: string,
): Promise<void> {
  // 보내기 전에 새 지문과 sending = 1로 기록한다. 전송 뒤 기록 전에 실행이 끊겨도 다음 실행이 다시 보내지 않는다.
  // 대가로, 전송 도중 끊기면 그 알림은 빠지고 sending = 1로 남는다(중복보다 누락을 택한다).
  await db.prepare(
    `INSERT INTO play_reviews (package_name, review_id, revision, star_rating, sending) VALUES (?, ?, ?, ?, 1)
     ON CONFLICT (package_name, review_id) DO UPDATE SET revision = excluded.revision,
       star_rating = excluded.star_rating, sending = 1`,
  ).bind(packageName, review.reviewId, revisionOf(review), review.starRating).run();
  const content = formatMessage({
    kind: previous ? "updated" : "new",
    previous: previous ? { starRating: previous.star_rating } : null,
    review, korean,
  }, { maxLength: DISCORD_MAX_LENGTH });
  try {
    await sendDiscord(discordUrl, content, fetcher);
  } catch (error) {
    // Discord가 4xx로 거절한 것이 확실할 때만 이전 상태로 되돌려 다음 실행에서 다시 보낸다.
    // 수정 리뷰는 행을 지우면 재시도 때 "새 리뷰"가 되고 이전 별점도 잃으므로, 이전 지문과 별점으로 복원한다.
    // 타임아웃·네트워크 오류·5xx는 실제로 게시됐을 수 있어 sending = 1을 남긴다.
    if (error instanceof DiscordRejected) {
      try {
        const restore = previous
          ? db.prepare(
            "UPDATE play_reviews SET revision = ?, star_rating = ?, sending = 0 WHERE package_name = ? AND review_id = ?",
          ).bind(previous.revision, previous.star_rating, packageName, review.reviewId)
          : db.prepare("DELETE FROM play_reviews WHERE package_name = ? AND review_id = ?").bind(packageName, review.reviewId);
        await restore.run();
      } catch (restoreError) {
        console.error(`${packageName} SENDING 복원 실패`, restoreError instanceof Error ? restoreError.message : "unknown");
      }
    }
    throw error;
  }
  await db.prepare("UPDATE play_reviews SET sending = 0 WHERE package_name = ? AND review_id = ?")
    .bind(packageName, review.reviewId).run();
}

const RAW = Symbol("raw statement");
type MeteredStatement = Statement & { [RAW]: Statement };

/** D1 쿼리마다 요청 한도를 센다. batch는 D1에서 쿼리 1개로 센다. */
function meteredDatabase(db: Database, budget: RequestBudget): Database {
  const wrap = (statement: Statement): MeteredStatement => ({
    [RAW]: statement,
    bind: (...values) => wrap(statement.bind(...values)),
    first: () => { budget.take(); return statement.first(); },
    all: () => { budget.take(); return statement.all(); },
    run: () => { budget.take(); return statement.run(); },
  });
  return {
    prepare: (sql) => wrap(db.prepare(sql)),
    batch: (statements) => {
      budget.take();
      // D1 batch에는 D1이 만든 원래 문장을 넘겨야 한다.
      return db.batch(statements.map((statement) => (statement as MeteredStatement)[RAW]));
    },
  };
}

// Discord 전송은 iOS 리뷰 Worker(src/ios-review-worker.ts)와 같은 규칙이다. iOS Worker를 바꾸지 않으려고 따로 둔다.
function discordEndpoint(webhookUrl: string): URL {
  let url: URL;
  try {
    url = new URL(webhookUrl);
  } catch {
    throw new Error("Invalid Discord endpoint");
  }
  if (url.protocol !== "https:" || url.hostname !== "discord.com" ||
      !url.pathname.startsWith("/api/webhooks/")) throw new Error("Invalid Discord endpoint");
  url.searchParams.set("wait", "true");
  return url;
}

async function sendDiscord(url: URL, content: string, fetcher: typeof fetch): Promise<void> {
  const response = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status >= 400 && response.status < 500) throw new DiscordRejected(response.status);
  if (!response.ok) throw new Error(`Discord HTTP ${response.status}`);
}

/** Discord가 요청을 받고 4xx로 거절했다. 메시지는 게시되지 않았다. */
class DiscordRejected extends Error {
  constructor(readonly status: number) {
    super(`Discord HTTP ${status}`);
  }
}

/**
 * 스케줄러 Worker(src/review-scheduler.ts)가 Service Binding으로 `POST /<packageName>`을 호출한다.
 * 앱마다 따로 호출해 실행당 CPU 10ms·요청 50개 한도를 앱마다 받는다. 이 Worker에는 Cron이 없고,
 * 공개 주소(workers.dev, 경로)를 열지 않아 바인딩으로만 닿는다.
 * waitUntil을 쓰지 않고 끝까지 기다려, 스케줄러가 성공·실패를 받게 한다.
 */
export default {
  async fetch(request: Request, env: PlayReviewWorkerEnv): Promise<Response> {
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    try {
      const packageName = decodeURIComponent(new URL(request.url).pathname.slice(1));
      await pollPlayReviews(env, fetch, packageName);
      return new Response("ok");
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown";
      console.error("Play review poll failed", message);
      return new Response(message, { status: 500 });
    }
  },
};
