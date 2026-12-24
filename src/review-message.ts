// 리뷰 알림 메시지 형식. Node API를 쓰지 않아 로컬 CLI와 Cloudflare Worker가 함께 쓴다.
import type { ReviewNotificationKind, ReviewObservation } from "./domain/review.js";
// 타입만 가져온다. 번들에는 state-store.ts(node:fs)가 들어가지 않는다.
import type { StoredReview } from "./state-store.js";

export interface ReviewMessageEvent {
  kind: ReviewNotificationKind;
  /** 수정 알림의 "별점 변경" 줄에만 쓴다. */
  previous: (Pick<StoredReview, "starRating"> & Partial<StoredReview>) | null;
  review: ReviewObservation;
  korean?: string;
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
  "io.github.teamentry.letterbox": ["LetterBox", "Android"],
  "com.booth.home.lgvv": ["Yeppi", "Android"],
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

  const original = normalizeReviewText(review.text);
  const bodyIndex = lines.push("", original) - 1;
  lines.push(`${review.store === "app-store" ? "작성" : "작성/수정"}: ${review.lastModifiedAt}`);
  const storeUrl = review.storeUrl ??
    (review.store !== "app-store" && Object.hasOwn(playApps, review.packageName)
      ? `https://play.google.com/store/apps/details?id=${review.packageName}`
      : null);
  if (storeUrl) lines.push(`스토어: ${storeUrl}`);
  const maxLength = options.maxLength;
  if (event.korean) {
    const labels = ["원문", "한국어 번역"];
    const fixed = lines.join("\n").length - original.length + labels.join("").length + 4;
    const room = maxLength === undefined ? Infinity : maxLength - fixed;
    if (room >= 32) {
      const source = literalReviewText(original);
      const korean = literalReviewText(event.korean);
      const sourceRoom = Math.max(Math.floor(room / 2), room - korean.length);
      const keptSource = trimText(source, sourceRoom);
      const keptKorean = trimText(korean, room - keptSource.length);
      lines[bodyIndex] = `${labels[0]}\n${keptSource}\n\n${labels[1]}\n${keptKorean}`;
      return lines.join("\n");
    }
  }
  const message = lines.join("\n");
  if (maxLength === undefined || message.length <= maxLength) return message;
  const room = maxLength - (message.length - original.length);
  if (room < 1) return trimText(message, maxLength);
  lines[bodyIndex] = trimText(original, room);
  return lines.join("\n");
}

function trimText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit <= 0) return "";
  const marker = limit > 9 ? "… (이하 생략)" : "…";
  let cut = limit - marker.length;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  // Markdown escape 중간을 자르면 다음 줄 줄바꿈을 먹을 수 있다.
  while (cut && text[cut - 1] === "\\") cut -= 1;
  return text.slice(0, cut) + marker;
}

function literalReviewText(text: string): string {
  return text.replace(/@/g, "@\u200b").replace(/https?:\/\/|www\./gi, (prefix) =>
    prefix.replace(/[:.]/, "$&\u200b")).replace(/[\\`*_~<>|\[\]#]/g, "\\$&");
}

function normalizeReviewText(text: string): string {
  return text.replaceAll("\t", "\n").trim() || "(내용 없음)";
}

/** Keep the established 2000-character budget and translation handling, then
 * put the title, text and identifier in separate Discord embed regions. */
export function formatDiscordReview(event: ReviewMessageEvent) {
  const lines = formatMessage(event, { maxLength: 2000 }).split("\n");
  const title = lines.shift()!;
  const identifier = lines.shift()!;
  const last = lines.at(-1);
  const url = last?.startsWith("스토어: https://") ? last.slice("스토어: ".length) : undefined;
  // Only links from the trusted store API or our constructed Google Play listing.
  let storeUrl: string | undefined;
  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "https:" && ["apps.apple.com", "play.google.com"].includes(parsed.hostname)) storeUrl = url;
    } catch { /* keep original metadata text */ }
  }
  if (storeUrl) lines.pop();
  const color = event.review.starRating <= 2 ? 0xe74c3c : event.review.starRating === 3 ? 0xf1c40f : 0x2ecc71;
  return {
    embeds: [{ title: trimText(title, 256), description: lines.join("\n") || " ",
      footer: { text: trimText(identifier, 1024) }, color, ...(storeUrl ? { url: storeUrl } : {}) }],
    allowed_mentions: { parse: [] },
  };
}
