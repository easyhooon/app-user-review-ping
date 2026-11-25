import { GoogleAuth } from "google-auth-library";
import type { ReviewObservation } from "./domain/review.js";
import {
  listPlayReviews,
  type ReviewListResponse,
  type ReviewPageRequester,
} from "./google-play-reviews.js";

export type { ReviewPageRequester } from "./google-play-reviews.js";

export class GooglePlayClient {
  private readonly auth = new GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/androidpublisher"],
  });

  constructor(private readonly requester?: ReviewPageRequester) {}

  async listReviews(packageName: string): Promise<ReviewObservation[]> {
    return listPlayReviews(packageName, (url) => this.requestPage(url));
  }

  private async requestPage(url: string): Promise<ReviewListResponse> {
    if (this.requester) return this.requester(url);
    const client = await this.auth.getClient();
    const response = await client.request<ReviewListResponse>({ url });
    return response.data;
  }
}
