import { GoogleAuth } from "google-auth-library";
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

interface ReviewListResponse {
  reviews?: ReviewResponse[];
  tokenPagination?: { nextPageToken?: string };
}

export type ReviewPageRequester = (
  url: string,
) => Promise<ReviewListResponse>;

export class GooglePlayClient {
  private readonly auth = new GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/androidpublisher"],
  });

  constructor(private readonly requester?: ReviewPageRequester) {}

  async listReviews(packageName: string): Promise<ReviewObservation[]> {
    const reviews: ReviewObservation[] = [];
    let pageToken: string | undefined;

    do {
      const url = new URL(
        "https://androidpublisher.googleapis.com/androidpublisher/v3/" +
          `applications/${encodeURIComponent(packageName)}/reviews`,
      );
      url.searchParams.set("maxResults", "100");
      if (pageToken) url.searchParams.set("token", pageToken);

      const page = await this.requestPage(url.toString());
      reviews.push(...parseReviews(packageName, page.reviews ?? []));
      pageToken = page.tokenPagination?.nextPageToken || undefined;
    } while (pageToken);

    return reviews;
  }

  private async requestPage(url: string): Promise<ReviewListResponse> {
    if (this.requester) return this.requester(url);
    const client = await this.auth.getClient();
    const response = await client.request<ReviewListResponse>({ url });
    return response.data;
  }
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
