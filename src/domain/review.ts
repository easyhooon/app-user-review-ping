export type ReviewNotificationKind = "new" | "updated";

export interface ReviewObservation {
  packageName: string;
  store?: "app-store";
  storeUrl?: string;
  revision?: string;
  reviewId: string;
  authorName: string;
  text: string;
  originalText?: string;
  starRating: number;
  reviewerLanguage?: string;
  reviewerTerritory?: string;
  appVersionCode?: number;
  appVersionName?: string;
  lastModifiedAt: string;
}

export function classifyReview(
  packageInitialized: boolean,
  previousLastModifiedAt: string | null,
  currentLastModifiedAt: string,
): ReviewNotificationKind | null {
  if (!packageInitialized) return null;
  if (previousLastModifiedAt === null) return "new";
  if (previousLastModifiedAt !== currentLastModifiedAt) return "updated";
  return null;
}
