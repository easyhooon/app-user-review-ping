import type { AppConfig } from "./config.js";
import type {
  ReviewNotificationKind,
  ReviewObservation,
} from "./domain/review.js";
import type { StoredReview } from "./state-store.js";

export interface NotificationEvent {
  kind: ReviewNotificationKind;
  previous: StoredReview | null;
  review: ReviewObservation;
  test?: boolean;
}

export interface Notifier {
  send(event: NotificationEvent): Promise<void>;
}

export type NotifierResolver = (packageName: string) => Notifier[];

type WebhookPlatform = "slack" | "discord" | "teams";
type WebhookFetch = (
  url: string,
  init: RequestInit,
) => Promise<{ ok: boolean; status: number }>;

const titles: Record<ReviewNotificationKind, string> = {
  new: "⭐ 새 Google Play 사용자 리뷰",
  updated: "✏️ Google Play 사용자 리뷰 수정",
};

export class ConsoleNotifier implements Notifier {
  async send(event: NotificationEvent): Promise<void> {
    console.log(formatMessage(event));
  }
}

export class WebhookNotifier implements Notifier {
  constructor(
    private readonly url: string,
    private readonly platform: WebhookPlatform,
    private readonly fetcher: WebhookFetch = fetch,
  ) {}

  async send(event: NotificationEvent): Promise<void> {
    const message = formatMessage(event);
    const response = await this.fetcher(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(webhookBody(this.platform, message)),
    });

    if (!response.ok) {
      throw new Error(`${this.platform} 웹훅 전송 실패: HTTP ${response.status}`);
    }
  }
}

export function createNotifiers(
  environment = process.env,
  fetcher: WebhookFetch = fetch,
): Notifier[] {
  const notifiers: Notifier[] = [];
  if (environment.SLACK_WEBHOOK_URL) {
    notifiers.push(
      new WebhookNotifier(environment.SLACK_WEBHOOK_URL, "slack", fetcher),
    );
  }
  if (environment.DISCORD_WEBHOOK_URL) {
    notifiers.push(
      new WebhookNotifier(environment.DISCORD_WEBHOOK_URL, "discord", fetcher),
    );
  }
  if (environment.TEAMS_WEBHOOK_URL) {
    notifiers.push(
      new WebhookNotifier(environment.TEAMS_WEBHOOK_URL, "teams", fetcher),
    );
  }
  return notifiers.length > 0 ? notifiers : [new ConsoleNotifier()];
}

export function createNotifierResolver(
  apps: AppConfig[],
  environment = process.env,
  fetcher: WebhookFetch = fetch,
): NotifierResolver {
  const defaultNotifiers = createNotifiers(environment, fetcher);
  const notifiersByPackage = new Map(
    apps.map((app) => [
      app.packageName,
      createAppNotifiers(app, environment, fetcher, defaultNotifiers),
    ]),
  );

  return (packageName) => notifiersByPackage.get(packageName) ?? defaultNotifiers;
}

export async function notifyAll(
  notifiers: Notifier[],
  event: NotificationEvent,
): Promise<void> {
  await Promise.all(notifiers.map((notifier) => notifier.send(event)));
}

export function formatMessage(event: NotificationEvent): string {
  const review = event.review;
  const stars = "★".repeat(review.starRating) +
    "☆".repeat(5 - review.starRating);
  const appPlatform = review.packageName === "com.nexters.bandalart"
    ? ["반다라트", "Android"]
    : review.store === "app-store" && review.packageName === "반다라트 iOS"
      ? ["반다라트", "iOS"]
      : review.packageName === "com.yeobee" && review.store !== "app-store"
        ? ["여비", "Android"]
        : review.store === "app-store" && review.packageName === "여비 iOS"
          ? ["여비", "iOS"]
          : null;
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

  lines.push("", normalizeReviewText(review.text));
  lines.push(`${review.store === "app-store" ? "작성" : "작성/수정"}: ${review.lastModifiedAt}`);
  const storeUrl = review.storeUrl ??
    (review.packageName === "com.nexters.bandalart" || review.packageName === "com.yeobee"
      ? `https://play.google.com/store/apps/details?id=${review.packageName}`
      : null);
  if (storeUrl) lines.push(`스토어: ${storeUrl}`);
  return lines.join("\n");
}

function createAppNotifiers(
  app: AppConfig,
  environment: NodeJS.ProcessEnv,
  fetcher: WebhookFetch,
  defaultNotifiers: Notifier[],
): Notifier[] {
  const routes = [
    [app.slackWebhookEnv, "slack"],
    [app.discordWebhookEnv, "discord"],
    [app.teamsWebhookEnv, "teams"],
  ] as const;
  const configuredRoutes = routes.filter(
    (route): route is readonly [string, WebhookPlatform] => Boolean(route[0]),
  );
  if (configuredRoutes.length === 0) return defaultNotifiers;

  return configuredRoutes.map(([environmentName, platform]) => {
    const url = environment[environmentName];
    if (!url) {
      throw new Error(
        `${app.packageName} 알림 환경 변수 ${environmentName}가 필요합니다.`,
      );
    }
    return new WebhookNotifier(url, platform, fetcher);
  });
}

function webhookBody(platform: WebhookPlatform, message: string): unknown {
  if (platform === "slack") return { text: message };
  if (platform === "discord") return { content: message };

  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.2",
          body: [{ type: "TextBlock", text: message, wrap: true }],
        },
      },
    ],
  };
}

function normalizeReviewText(text: string): string {
  return text.replaceAll("\t", "\n").trim() || "(내용 없음)";
}
