import { AppStoreClient, createAppleRequester } from "./app-store.js";
import { loadConfig } from "./config.js";
import { createNotifierResolver } from "./notifier.js";
import { nextPollDelaySeconds } from "./polling-delay.js";
import { pollOnce } from "./poller.js";

const mode = process.argv[2];
if (mode !== "once" && mode !== "watch") {
  throw new Error("사용법: ios-cli.ts once|watch");
}

const config = await loadConfig(
  process.env.APP_USER_REVIEW_PING_IOS_CONFIG ?? "ios.watch.config.json",
);
if (config.stateFile === ".data/state.json") {
  throw new Error("iOS 상태 파일은 Android와 분리해야 합니다.");
}
const appIds = new Map(config.apps.map((app) => {
  if (!app.appStoreId) throw new Error(`${app.packageName}: appStoreId가 필요합니다.`);
  return [app.packageName, app.appStoreId];
}));
const keyId = process.env.APP_STORE_CONNECT_KEY_ID;
const keyPath = process.env.APP_STORE_CONNECT_KEY_PATH;
if (!keyId || !keyPath) {
  throw new Error("APP_STORE_CONNECT_KEY_ID와 APP_STORE_CONNECT_KEY_PATH가 필요합니다.");
}
const keyType = process.env.APP_STORE_CONNECT_KEY_TYPE ?? "individual";
const issuerId = process.env.APP_STORE_CONNECT_ISSUER_ID;
if (keyType !== "team" && keyType !== "individual") {
  throw new Error("APP_STORE_CONNECT_KEY_TYPE은 team 또는 individual이어야 합니다.");
}
if (keyType === "team" && !issuerId) {
  throw new Error("팀 키에는 APP_STORE_CONNECT_ISSUER_ID가 필요합니다.");
}
const requester = await createAppleRequester(keyType === "team"
  ? { type: "team", keyId, keyPath, issuerId: issuerId! }
  : { type: "individual", keyId, keyPath });
const client = new AppStoreClient(requester);
const resolveNotifiers = createNotifierResolver(config.apps);

const tick = async (): Promise<boolean> => {
  const startedAt = new Date().toISOString();
  try {
    const summary = await pollOnce(config, {
      listReviews: (appName) => client.listReviews(appIds.get(appName)!, appName),
    }, resolveNotifiers);
    console.log(
      `${startedAt} apps=${summary.apps} reviews=${summary.reviews} notifications=${summary.notifications}`,
    );
    return true;
  } catch (error) {
    console.error(`${startedAt} iOS poll failed`, error);
    if (mode === "once") process.exitCode = 1;
    return false;
  }
};

if (mode === "once") {
  await tick();
} else {
  let consecutiveFailures = 0;
  const scheduleNext = async (): Promise<void> => {
    const succeeded = await tick();
    consecutiveFailures = succeeded ? 0 : consecutiveFailures + 1;
    const delay = nextPollDelaySeconds(config.pollIntervalSeconds, consecutiveFailures);
    if (!succeeded) console.error(`${delay}초 후 다시 시도합니다.`);
    setTimeout(() => void scheduleNext(), delay * 1000);
  };
  await scheduleNext();
}
