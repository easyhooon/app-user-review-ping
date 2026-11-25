import type { Config } from "./config.js";
import { classifyReview, type ReviewObservation } from "./domain/review.js";
import type { GooglePlayClient } from "./google-play.js";
import {
  notifyAll,
  type Notifier,
  type NotifierResolver,
} from "./notifier.js";
import { FileStateStore } from "./state-store.js";

export interface PollSummary {
  apps: number;
  reviews: number;
  notifications: number;
}

export async function pollOnce(
  config: Config,
  client: Pick<GooglePlayClient, "listReviews">,
  resolveNotifiers: NotifierResolver,
): Promise<PollSummary> {
  const store = new FileStateStore(config.stateFile);
  await store.load();

  const results = await Promise.all(
    config.apps.map(async (app) => ({
      packageName: app.packageName,
      reviews: await client.listReviews(app.packageName),
    })),
  );

  let reviews = 0;
  let notifications = 0;
  for (const result of results) {
    const initialized = store.isPackageInitialized(result.packageName);
    const notifiers = resolveNotifiers(result.packageName);

    for (const review of result.reviews) {
      reviews += 1;
      notifications += await processReview(
        store,
        review,
        initialized,
        notifiers,
      );
    }

    store.markPackageInitialized(result.packageName);
  }

  await store.save();
  return { apps: results.length, reviews, notifications };
}

async function processReview(
  store: FileStateStore,
  review: ReviewObservation,
  packageInitialized: boolean,
  notifiers: Notifier[],
): Promise<number> {
  const previous = store.get(review) ?? null;
  const kind = classifyReview(
    packageInitialized,
    previous?.revision ?? previous?.lastModifiedAt ?? null,
    review.revision ?? review.lastModifiedAt,
  );

  if (kind) {
    await notifyAll(notifiers, { kind, previous, review });
  }

  store.set(review);
  return kind ? 1 : 0;
}
