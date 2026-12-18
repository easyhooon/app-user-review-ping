import { appleWorkerToken, validWorkerKeyConfig, type AppleWorkerKey } from "./apple-jwt.js";
import { AppStoreClient, type ApplePage } from "./app-store-reviews.js";
import type { ReviewObservation } from "./domain/review.js";
import { translateAppleReview } from "./korean-review.js";
import { formatMessage } from "./review-message.js";

// 로컬 `ios:watch`(src/ios-cli.ts + src/poller.ts)를 Cron Trigger와 D1로 옮긴 것이다. Worker 하나가 앱 하나를 맡는다.
// 상태 파일 대신 D1의 review_apps(기준점 저장 여부, lease)와 reviews(리뷰별 내용 지문)를 쓴다.
// Apple 웹훅에는 고객 리뷰 이벤트가 없어 Cron으로만 조회한다.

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

export interface ReviewWorkerEnv extends AppleWorkerKey {
  DB: Database;
  /** 메시지 제목에 쓰는 이름. "반다라트 iOS" 또는 "여비 iOS"여야 [앱 · iOS] 제목이 붙는다. */
  APP_NAME: string;
  APP_STORE_ID: string;
  DISCORD_WEBHOOK_URL: string;
  /** 선택 설정. 이 키가 없으면 리뷰 원문을 외부 번역 서비스에 보내지 않는다. */
  REVIEW_TRANSLATION_API_KEY?: string;
}

export interface ReviewPollResult {
  reviews: number;
  notifications: number;
  /** 실행당 전송 상한에 걸려 다음 실행으로 미룬 알림 수 */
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

const REQUEST_TIMEOUT_MS = 15_000;
const LEASE_MS = 120_000;
// 무료 플랜은 실행당 D1 쿼리 50개다. 알림 1건에 쿼리 3개(lease 연장, SENDING 기록, 확정)를 쓰므로
// 고정 쿼리 4개와 합쳐 34개 안에 들도록 상한을 둔다. 남은 알림은 다음 Cron이 보낸다.
const MAX_SENDS_PER_RUN = 10;
const DISCORD_MAX_LENGTH = 2000;

export async function pollReviewWorker(
  env: ReviewWorkerEnv, fetcher: typeof fetch = fetch,
): Promise<ReviewPollResult> {
  if (!env.DB || !env.APP_NAME?.trim() || !/^\d{1,20}$/.test(env.APP_STORE_ID ?? "") ||
      !env.DISCORD_WEBHOOK_URL || !validWorkerKeyConfig(env)) {
    throw new Error("iOS 리뷰 Worker 설정이 빠졌습니다.");
  }
  // 웹훅 주소 오류는 SENDING 기록 전에 걸러야 한다. 기록 뒤에 실패하면 게시되지 않은 알림이 SENDING으로 묻힌다.
  const discordUrl = discordEndpoint(env.DISCORD_WEBHOOK_URL);
  const appId = env.APP_STORE_ID;
  const token = await appleWorkerToken(env);
  const client = new AppStoreClient(async (url) => {
    const response = await fetcher(url, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`App Store Connect 리뷰 조회 실패: HTTP ${response.status}`);
    return await response.json() as ApplePage;
  });
  const list = () => client.listReviews(appId, env.APP_NAME);
  const result: ReviewPollResult = { reviews: 0, notifications: 0, deferred: 0, baseline: false, skipped: false };

  const initialized = await env.DB.prepare("SELECT app_id FROM review_apps WHERE app_id = ?")
    .bind(appId).first<{ app_id: string }>();
  if (!initialized) {
    // 첫 실행은 지금 있는 리뷰를 기준점으로만 저장하고 보내지 않는다(로컬과 같다).
    // 리뷰마다 INSERT하면 쿼리 한도를 넘으므로 JSON 한 번으로 넣는다.
    const reviews = await list();
    const rows = reviews.map((review) => ({ id: review.reviewId, revision: review.revision, star: review.starRating }));
    await env.DB.batch([
      env.DB.prepare(
        `INSERT OR IGNORE INTO reviews (app_id, review_id, revision, star_rating)
         SELECT ?, json_extract(value, '$.id'), json_extract(value, '$.revision'), json_extract(value, '$.star')
         FROM json_each(?)`,
      ).bind(appId, JSON.stringify(rows)),
      env.DB.prepare("INSERT OR IGNORE INTO review_apps (app_id) VALUES (?)").bind(appId),
    ]);
    return { ...result, reviews: reviews.length, baseline: true };
  }

  // 실행이 겹치면(수동 실행, 지연된 Cron) 같은 리뷰를 두 번 보낸다. lease를 못 잡으면 다른 실행에 맡긴다.
  const leaseToken = crypto.randomUUID();
  const now = Date.now();
  const claimed = await env.DB.prepare(
    "UPDATE review_apps SET lease_until = ?, lease_token = ? WHERE app_id = ? AND lease_until < ?",
  ).bind(now + LEASE_MS, leaseToken, appId, now).run();
  if (claimed.meta.changes === 0) return { ...result, skipped: true };
  try {
    const reviews = await list();
    result.reviews = reviews.length;
    const stored = await env.DB.prepare(
      "SELECT review_id, revision, star_rating, sending FROM reviews WHERE app_id = ?",
    ).bind(appId).all<StoredRow>();
    const previousById = new Map(stored.results.map((row) => [row.review_id, row]));
    // SENDING이 남아 있으면 이전 실행이 Discord 응답을 확인하지 못했다. 알림이 빠졌을 수 있다.
    const stuck = stored.results.filter((row) => row.sending === 1).map((row) => row.review_id);
    if (stuck.length > 0) console.warn(`${env.APP_NAME} 전송 확인 안 된 리뷰(SENDING): ${stuck.join(", ")}`);

    // 오래된 리뷰부터 보낸다. 같은 내용 지문이면 SENDING이어도 다시 보내지 않는다.
    const pending = reviews
      .filter((review) => previousById.get(review.reviewId)?.revision !== review.revision)
      .sort((a, b) => a.lastModifiedAt.localeCompare(b.lastModifiedAt) || a.reviewId.localeCompare(b.reviewId));
    result.deferred = Math.max(0, pending.length - MAX_SENDS_PER_RUN);
    if (result.deferred > 0) {
      console.warn(`${env.APP_NAME} 알림 ${result.deferred}건은 실행당 상한(${MAX_SENDS_PER_RUN}) 때문에 다음 실행으로 미룹니다.`);
    }

    const batch = pending.slice(0, MAX_SENDS_PER_RUN);
    const rejected: DiscordRejected[] = [];
    for (const [index, review] of batch.entries()) {
      // 실행이 길어져 lease가 만료되면 다른 실행이 같은 리뷰를 보낼 수 있다. 보내기 전마다 연장하고, 뺏겼으면 멈춘다.
      const renewed = await env.DB.prepare(
        "UPDATE review_apps SET lease_until = ? WHERE app_id = ? AND lease_token = ?",
      ).bind(Date.now() + LEASE_MS, appId, leaseToken).run();
      if (renewed.meta.changes === 0) break;
      try {
        const korean = await translateAppleReview(review.text, env.REVIEW_TRANSLATION_API_KEY, fetcher);
        await sendOnce(env, appId, review, previousById.get(review.reviewId) ?? null, discordUrl, fetcher, korean);
        result.notifications++;
      } catch (error) {
        if (!(error instanceof DiscordRejected)) throw error;
        // 429는 웹훅 전체 속도 제한이다. 나머지는 다음 실행에 넘긴다(중복은 생기지 않는다).
        if (error.status === 429) {
          result.deferred += batch.length - index;
          console.warn(`${env.APP_NAME} Discord 429: 알림 ${batch.length - index}건을 다음 실행으로 미룹니다.`);
          break;
        }
        // 400·413은 이 메시지만의 문제일 수 있어, 그 리뷰만 되돌리고 다음 리뷰로 넘어간다.
        // 그래야 한 리뷰가 뒤 리뷰 알림을 영구히 막지 않는다. 401·403·404 등은 웹훅 전체 문제라 멈춘다.
        if (error.status === 400 || error.status === 413) {
          console.error(`${env.APP_NAME} 리뷰 ${review.reviewId} Discord 거절: HTTP ${error.status}`);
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
      await env.DB.prepare(
        "UPDATE review_apps SET lease_until = 0, lease_token = '' WHERE app_id = ? AND lease_token = ?",
      ).bind(appId, leaseToken).run();
    } catch (error) {
      console.error("iOS 리뷰 lease 해제 실패", error instanceof Error ? error.message : "unknown");
    }
  }
}

async function sendOnce(
  env: ReviewWorkerEnv, appId: string, review: ReviewObservation, previous: StoredRow | null,
  discordUrl: URL, fetcher: typeof fetch, korean?: string,
): Promise<void> {
  // 보내기 전에 새 지문과 sending = 1로 기록한다. 전송 뒤 기록 전에 실행이 끊겨도 다음 실행이 다시 보내지 않는다.
  // 대가로, 전송 도중 끊기면 그 알림은 빠지고 sending = 1로 남는다(중복보다 누락을 택한다).
  await env.DB.prepare(
    `INSERT INTO reviews (app_id, review_id, revision, star_rating, sending) VALUES (?, ?, ?, ?, 1)
     ON CONFLICT (app_id, review_id) DO UPDATE SET revision = excluded.revision,
       star_rating = excluded.star_rating, sending = 1`,
  ).bind(appId, review.reviewId, review.revision, review.starRating).run();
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
          ? env.DB.prepare(
            "UPDATE reviews SET revision = ?, star_rating = ?, sending = 0 WHERE app_id = ? AND review_id = ?",
          ).bind(previous.revision, previous.star_rating, appId, review.reviewId)
          : env.DB.prepare("DELETE FROM reviews WHERE app_id = ? AND review_id = ?").bind(appId, review.reviewId);
        await restore.run();
      } catch (restoreError) {
        console.error("iOS 리뷰 SENDING 복원 실패", restoreError instanceof Error ? restoreError.message : "unknown");
      }
    }
    throw error;
  }
  await env.DB.prepare("UPDATE reviews SET sending = 0 WHERE app_id = ? AND review_id = ?")
    .bind(appId, review.reviewId).run();
}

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

type WaitUntil = { waitUntil(promise: Promise<unknown>): void };

async function runCron(env: ReviewWorkerEnv): Promise<void> {
  try {
    const r = await pollReviewWorker(env);
    console.log(`${env.APP_NAME} cron reviews=${r.reviews} notifications=${r.notifications} deferred=${r.deferred} baseline=${r.baseline} skipped=${r.skipped}`);
  } catch (error) {
    console.error(`${env.APP_NAME} cron poll failed`, error instanceof Error ? error.message : "unknown");
    throw error;
  }
}

export default {
  async scheduled(_controller: unknown, env: ReviewWorkerEnv, ctx: WaitUntil) {
    ctx.waitUntil(runCron(env));
  },
  // 무료 플랜 Cron Trigger가 계정당 5개라, 스케줄러 Worker(src/review-scheduler.ts)가 Service Binding으로 호출한다.
  // 공개 주소(workers.dev, 경로)는 열지 않아 바인딩으로만 닿는다. 호출마다 따로 실행돼 CPU 한도도 따로 받는다.
  // waitUntil을 쓰지 않고 끝까지 기다려, 스케줄러가 성공·실패를 받게 한다.
  async fetch(request: Request, env: ReviewWorkerEnv): Promise<Response> {
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    try {
      await runCron(env);
      return new Response("ok");
    } catch (error) {
      return new Response(error instanceof Error ? error.message : "unknown", { status: 500 });
    }
  },
};
