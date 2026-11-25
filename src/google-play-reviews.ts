// Google Play 리뷰 목록 조회·파싱. Node API를 쓰지 않아 로컬 CLI(src/google-play.ts)와 Cloudflare Worker가 함께 쓴다.
// Worker가 D1에 저장하는 내용 지문(lastModifiedAt)이 로컬 상태 파일과 같아야 seed 뒤 중복 알림이 나지 않으므로,
// 파싱은 이 파일 하나에만 둔다.
import type { ReviewObservation } from "./domain/review.js";

interface TimestampResponse {
  seconds?: string;
  nanos?: number;
}

interface UserCommentResponse {
  text?: string;
  originalText?: string;
  starRating?: number;
  reviewerLanguage?: string;
  appVersionCode?: number;
  appVersionName?: string;
  lastModified?: TimestampResponse;
}

interface ReviewResponse {
  reviewId?: string;
  authorName?: string;
  comments?: Array<{ userComment?: UserCommentResponse }>;
}

export interface ReviewListResponse {
  reviews?: ReviewResponse[];
  tokenPagination?: { nextPageToken?: string };
}

export type ReviewPageRequester = (
  url: string,
) => Promise<ReviewListResponse>;

/** 모든 페이지를 읽어 리뷰를 돌려준다. Play Reviews API는 최근 7일 안에 작성·수정된 리뷰만 준다. */
export async function listPlayReviews(
  packageName: string, requestPage: ReviewPageRequester,
): Promise<ReviewObservation[]> {
  const reviews: ReviewObservation[] = [];
  let pageToken: string | undefined;

  do {
    const url = new URL(
      "https://androidpublisher.googleapis.com/androidpublisher/v3/" +
        `applications/${encodeURIComponent(packageName)}/reviews`,
    );
    url.searchParams.set("maxResults", "100");
    if (pageToken) url.searchParams.set("token", pageToken);

    const page = await requestPage(url.toString());
    reviews.push(...parseReviews(packageName, page.reviews ?? []));
    pageToken = page.tokenPagination?.nextPageToken || undefined;
  } while (pageToken);

  return reviews;
}

function parseReviews(
  packageName: string,
  reviews: ReviewResponse[],
): ReviewObservation[] {
  return reviews.flatMap((review) => {
    if (!review.reviewId) return [];
    const userComment = review.comments
      ?.map((comment) => comment.userComment)
      .find((comment): comment is UserCommentResponse => Boolean(comment));
    if (!userComment || typeof userComment.text !== "string") return [];
    if (
      !Number.isInteger(userComment.starRating) ||
      (userComment.starRating as number) < 1 ||
      (userComment.starRating as number) > 5
    ) {
      return [];
    }

    const lastModifiedAt = timestampToIso(userComment.lastModified);
    if (!lastModifiedAt) return [];

    return [{
      packageName,
      reviewId: review.reviewId,
      authorName: review.authorName?.trim() || "익명 사용자",
      text: userComment.text,
      ...(userComment.originalText
        ? { originalText: userComment.originalText }
        : {}),
      starRating: userComment.starRating as number,
      ...(userComment.reviewerLanguage
        ? { reviewerLanguage: userComment.reviewerLanguage }
        : {}),
      ...(Number.isInteger(userComment.appVersionCode)
        ? { appVersionCode: userComment.appVersionCode }
        : {}),
      ...(userComment.appVersionName
        ? { appVersionName: userComment.appVersionName }
        : {}),
      lastModifiedAt,
    }];
  });
}

function timestampToIso(timestamp: TimestampResponse | undefined): string | null {
  if (!timestamp?.seconds || !/^-?\d+$/.test(timestamp.seconds)) return null;
  const milliseconds = Number(timestamp.seconds) * 1_000 +
    Math.floor((timestamp.nanos ?? 0) / 1_000_000);
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
