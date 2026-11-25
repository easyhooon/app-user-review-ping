// App Store Connect 고객 리뷰 조회·파싱. Node API를 쓰지 않아 로컬 CLI와 Cloudflare Worker가 함께 쓴다.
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

export interface ApplePage {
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
        const review = await parseReview(item, appName, appStoreId);
        reviews.set(review.reviewId, review);
      }
      next = page.links?.next || undefined;
    }
    return [...reviews.values()];
  }
}

async function parseReview(
  item: AppleReview, appName: string, appStoreId: string,
): Promise<ReviewObservation> {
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
    revision: await reviewRevision(created, rating, attributes.title, attributes.body),
  };
}

/**
 * 리뷰 내용 지문. Apple 응답에 수정 시각이 없어 이 값이 바뀌면 "수정"으로 본다.
 * 로컬 상태 파일과 D1에 저장된 값과 같아야 하므로 입력 배열(title이 없으면 null로 직렬화)을 바꾸지 않는다.
 */
export async function reviewRevision(
  createdDate: string, rating: number, title: string | undefined, body: string,
): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify([createdDate, rating, title, body]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
