// 리뷰 알림 메시지 형식. Node API를 쓰지 않아 로컬 CLI와 Cloudflare Worker가 함께 쓴다.
import type { ReviewNotificationKind, ReviewObservation } from "./domain/review.js";
// 타입만 가져온다. 번들에는 state-store.ts(node:fs)가 들어가지 않는다.
import type { StoredReview } from "./state-store.js";

export interface ReviewMessageEvent {
  kind: ReviewNotificationKind;
  /** 수정 알림의 "별점 변경" 줄에만 쓴다. */
  previous: (Pick<StoredReview, "starRating"> & Partial<StoredReview>) | null;
  review: ReviewObservation;
  test?: boolean;
}

const titles: Record<ReviewNotificationKind, string> = {
  new: "⭐ 새 Google Play 사용자 리뷰",
  updated: "✏️ Google Play 사용자 리뷰 수정",
};

/**
 * 제목에 [앱 · 플랫폼]을 붙일 앱. App Store는 Worker·CLI의 APP_NAME, Google Play는 패키지명으로 찾는다.
 * 표에 없는 앱은 [App User Review Ping] 제목을 쓴다.
 */
const appStoreApps: Record<string, readonly [string, string]> = {
  "반다라트 iOS": ["반다라트", "iOS"],
  "여비 iOS": ["여비", "iOS"],
  "키꾸 iOS": ["키꾸", "iOS"],
  "RemoteScreen iOS": ["RemoteScreen", "iOS"],
};
const playApps: Record<string, readonly [string, string]> = {
  "com.nexters.bandalart": ["반다라트", "Android"],
  "com.yeobee": ["여비", "Android"],
  "io.github.teamentry.kiku": ["키꾸", "Android"],
  "com.sharing.screen.android": ["RemoteScreen", "Android"],
  "io.github.teamentry.musicstatics": ["ILoveMyTaste", "Android"],
};

/**
 * maxLength를 주면 리뷰 본문을 줄여 메시지 전체를 그 길이 안에 맞춘다.
 * Discord는 2000자를 넘는 메시지를 400으로 거절하므로 Worker는 2000을 넘긴다.
 */
export function formatMessage(
  event: ReviewMessageEvent, options: { maxLength?: number } = {},
): string {
  const review = event.review;
  const stars = "★".repeat(review.starRating) +
    "☆".repeat(5 - review.starRating);
  const knownApps = review.store === "app-store" ? appStoreApps : playApps;
  const appPlatform = Object.hasOwn(knownApps, review.packageName) ? knownApps[review.packageName] : null;
  const title = appPlatform
    ? `[${appPlatform[0]} · ${appPlatform[1]}] ${event.kind === "new" ? "⭐ 새 사용자 리뷰" : "✏️ 사용자 리뷰 수정"}`
    : `[App User Review Ping] ${review.store === "app-store"
      ? (event.kind === "new" ? "⭐ 새 App Store 사용자 리뷰" : "✏️ App Store 사용자 리뷰 수정")
      : titles[event.kind]}`;
  const lines = [
    event.test ? `[테스트 알림] ${title}` : title,
    review.packageName,
    `${stars} (${review.starRating}/5) · ${review.authorName}`,
  ];

  const metadata = [
    review.reviewerLanguage ? `언어 ${review.reviewerLanguage}` : null,
    review.reviewerTerritory ? `국가 ${review.reviewerTerritory}` : null,
    review.appVersionName || review.appVersionCode !== undefined
      ? `앱 ${review.appVersionName ?? "버전명 없음"}${
        review.appVersionCode !== undefined ? ` (${review.appVersionCode})` : ""
      }`
      : null,
  ].filter((value): value is string => Boolean(value));
  if (metadata.length > 0) lines.push(metadata.join(" · "));

  if (
    event.kind === "updated" &&
    event.previous &&
    event.previous.starRating !== review.starRating
  ) {
    lines.push(`별점 변경: ${event.previous.starRating} → ${review.starRating}`);
  }

  const bodyIndex = lines.push("", normalizeReviewText(review.text)) - 1;
  lines.push(`${review.store === "app-store" ? "작성" : "작성/수정"}: ${review.lastModifiedAt}`);
  const storeUrl = review.storeUrl ??
    (review.store !== "app-store" && Object.hasOwn(playApps, review.packageName)
      ? `https://play.google.com/store/apps/details?id=${review.packageName}`
      : null);
  if (storeUrl) lines.push(`스토어: ${storeUrl}`);
  const message = lines.join("\n");
  const maxLength = options.maxLength;
  if (maxLength === undefined || message.length <= maxLength) return message;
  const marker = "… (이하 생략)";
  const room = maxLength - (message.length - lines[bodyIndex]!.length) - marker.length;
  if (room < 1) return message.slice(0, maxLength);
  // 서로게이트 쌍 중간에서 자르지 않는다.
  let cut = room;
  const code = lines[bodyIndex]!.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  lines[bodyIndex] = `${lines[bodyIndex]!.slice(0, cut)}${marker}`;
  return lines.join("\n");
}

function normalizeReviewText(text: string): string {
  return text.replaceAll("\t", "\n").trim() || "(내용 없음)";
}
