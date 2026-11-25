import { createHash, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ReviewObservation } from "./domain/review.js";

interface AppleReview {
  id?: string;
  attributes?: {
    body?: string;
    createdDate?: string;
    rating?: number;
    reviewerNickname?: string;
    title?: string;
    territory?: string;
  };
}

interface ApplePage {
  data?: AppleReview[];
  links?: { next?: string | null };
}

export type ApplePageRequester = (url: string) => Promise<ApplePage>;

export class AppStoreClient {
  constructor(private readonly requester: ApplePageRequester) {}

  async listReviews(appStoreId: string, appName: string): Promise<ReviewObservation[]> {
    if (!/^\d+$/.test(appStoreId)) throw new Error("App Store ID는 숫자여야 합니다.");
    const initial = new URL(
      `https://api.appstoreconnect.apple.com/v1/apps/${appStoreId}/customerReviews`,
    );
    initial.searchParams.set("limit", "200");
    initial.searchParams.set("sort", "-createdDate");
    let next: string | undefined = initial.toString();
    const visited = new Set<string>();
    const reviews = new Map<string, ReviewObservation>();

    while (next) {
      const url = new URL(next);
      if (url.origin !== initial.origin || url.pathname !== initial.pathname ||
          visited.has(url.toString())) {
        throw new Error("App Store 리뷰 페이지네이션 링크가 올바르지 않습니다.");
      }
      visited.add(url.toString());
      const page = await this.requester(url.toString());
      if (!Array.isArray(page.data)) throw new Error("App Store 리뷰 응답에 data 배열이 없습니다.");
      for (const item of page.data) {
        const review = parseReview(item, appName, appStoreId);
        reviews.set(review.reviewId, review);
      }
      next = page.links?.next || undefined;
    }
    return [...reviews.values()];
  }
}

function parseReview(item: AppleReview, appName: string, appStoreId: string): ReviewObservation {
  const attributes = item.attributes;
  const created = attributes?.createdDate;
  const rating = attributes?.rating;
  if (!item.id || !attributes || typeof attributes.body !== "string" ||
      !created || Number.isNaN(Date.parse(created)) ||
      !Number.isInteger(rating) || rating === undefined ||
      rating < 1 || rating > 5) {
    throw new Error("App Store 리뷰 응답에 필수 필드가 없거나 잘못되었습니다.");
  }
  const text = [attributes.title, attributes.body].filter(Boolean).join("\n");
  const revision = createHash("sha256")
    .update(JSON.stringify([created, attributes.rating, attributes.title, attributes.body]))
    .digest("hex");
  return {
    packageName: appName,
    store: "app-store",
    storeUrl: `https://apps.apple.com/app/id${appStoreId}`,
    reviewId: item.id,
    authorName: attributes.reviewerNickname?.trim() || "익명 사용자",
    text,
    starRating: rating,
    ...(attributes.territory ? { reviewerTerritory: attributes.territory } : {}),
    lastModifiedAt: new Date(created).toISOString(),
    revision,
  };
}

export function individualToken(keyId: string, privateKey: string, now = Date.now()): string {
  return signedToken(keyId, privateKey, { sub: "user" }, now);
}

export function teamToken(
  keyId: string,
  issuerId: string,
  privateKey: string,
  now = Date.now(),
): string {
  if (!/^[0-9a-fA-F-]{36}$/.test(issuerId)) {
    throw new Error("Apple 팀 Issuer ID가 올바르지 않습니다.");
  }
  return signedToken(keyId, privateKey, { iss: issuerId }, now);
}

function signedToken(
  keyId: string,
  privateKey: string,
  subject: { sub: "user" } | { iss: string },
  now: number,
): string {
  if (!/^[A-Za-z0-9]+$/.test(keyId)) throw new Error("Apple 키 ID가 올바르지 않습니다.");
  const header = base64url({ alg: "ES256", kid: keyId, typ: "JWT" });
  const iat = Math.floor(now / 1000);
  const payload = base64url({
    ...subject, iat, exp: iat + 1200, aud: "appstoreconnect-v1",
  });
  const input = `${header}.${payload}`;
  const signature = sign("sha256", Buffer.from(input), {
    key: privateKey, dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `${input}.${signature}`;
}

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export async function createAppleRequester(
  credentials:
    | { type: "individual"; keyId: string; keyPath: string }
    | { type: "team"; keyId: string; issuerId: string; keyPath: string },
  fetcher: typeof fetch = fetch,
): Promise<ApplePageRequester> {
  if (!credentials.keyPath) throw new Error("Apple 키 파일 경로가 필요합니다.");
  const privateKey = await readFile(credentials.keyPath, "utf8");
  return async (url) => {
    const token = credentials.type === "team"
      ? teamToken(credentials.keyId, credentials.issuerId, privateKey)
      : individualToken(credentials.keyId, privateKey);
    const response = await fetcher(url, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
    });
    if (!response.ok) {
      throw new Error(`App Store Connect 리뷰 조회 실패: HTTP ${response.status}`);
    }
    return await response.json() as ApplePage;
  };
}
