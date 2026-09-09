import { loadConfig } from "./config.js";
import {
  classifyReview,
  type ReviewObservation,
} from "./domain/review.js";
import { GooglePlayClient } from "./google-play.js";
import { formatMessage } from "./notifier.js";
import { createNotifierResolver } from "./notifier.js";
import { nextPollDelaySeconds } from "./polling-delay.js";
import { pollOnce } from "./poller.js";

const command = process.argv[2] ?? "once";
const configPath = process.env.APP_USER_REVIEW_PING_CONFIG ??
  process.env.PLAY_USER_REVIEW_PING_CONFIG ??
  "watch.config.json";

if (command === "demo") {
  runDemo();
} else if (command === "once" || command === "watch") {
  await run(command);
} else {
  throw new Error(`알 수 없는 명령: ${command}`);
}

async function run(mode: "once" | "watch"): Promise<void> {
  const config = await loadConfig(configPath);
  const client = new GooglePlayClient();
  const resolveNotifiers = createNotifierResolver(config.apps);

  const tick = async (): Promise<boolean> => {
    const startedAt = new Date().toISOString();
    try {
      const summary = await pollOnce(config, client, resolveNotifiers);
      console.log(
        `${startedAt} apps=${summary.apps} reviews=${summary.reviews} ` +
          `notifications=${summary.notifications}`,
      );
      return true;
    } catch (error) {
      console.error(`${startedAt} poll failed`, error);
      if (mode === "once") process.exitCode = 1;
      return false;
    }
  };

  if (mode === "once") {
    await tick();
    return;
  }

  console.log(`${config.pollIntervalSeconds}초 간격으로 감시합니다.`);
  let consecutiveFailures = 0;

  const scheduleNext = async (): Promise<void> => {
    const succeeded = await tick();
    consecutiveFailures = succeeded ? 0 : consecutiveFailures + 1;
    const delaySeconds = nextPollDelaySeconds(
      config.pollIntervalSeconds,
      consecutiveFailures,
    );

    if (!succeeded) console.error(`${delaySeconds}초 후 다시 시도합니다.`);
    setTimeout(() => void scheduleNext(), delaySeconds * 1_000);
  };

  await scheduleNext();
}

function runDemo(): void {
  const baseline: ReviewObservation = {
    packageName: "com.example.app",
    reviewId: "review-1",
    authorName: "테스터",
    text: "알림이 잘 도착해요!",
    starRating: 5,
    reviewerLanguage: "ko",
    appVersionCode: 42,
    appVersionName: "1.2.0",
    lastModifiedAt: "2026-09-03T00:00:00.000Z",
  };
  const kind = classifyReview(true, null, baseline.lastModifiedAt);
  if (!kind) return;
  console.log(formatMessage({ kind, previous: null, review: baseline }));
}
