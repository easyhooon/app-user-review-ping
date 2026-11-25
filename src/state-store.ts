import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ReviewObservation } from "./domain/review.js";

export interface StoredReview {
  lastModifiedAt: string;
  revision?: string;
  starRating: number;
  text: string;
  observedAt: string;
}

interface StateDocument {
  version: 1;
  initializedPackages: Record<string, true>;
  reviews: Record<string, StoredReview>;
}

export class FileStateStore {
  private state: StateDocument = {
    version: 1,
    initializedPackages: {},
    reviews: {},
  };

  constructor(private readonly path: string) {}

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as StateDocument;
      if (
        parsed.version === 1 &&
        parsed.initializedPackages &&
        parsed.reviews
      ) {
        this.state = parsed;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  isPackageInitialized(packageName: string): boolean {
    return this.state.initializedPackages[packageName] === true;
  }

  markPackageInitialized(packageName: string): void {
    this.state.initializedPackages[packageName] = true;
  }

  get(review: ReviewObservation): StoredReview | undefined {
    return this.state.reviews[reviewKey(review.packageName, review.reviewId)];
  }

  set(review: ReviewObservation): void {
    this.state.reviews[reviewKey(review.packageName, review.reviewId)] = {
      lastModifiedAt: review.lastModifiedAt,
      ...(review.revision ? { revision: review.revision } : {}),
      starRating: review.starRating,
      text: review.text,
      observedAt: new Date().toISOString(),
    };
  }

  async save(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporaryPath = `${this.path}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(this.state, null, 2)}\n`, {
      mode: 0o600,
    });
    await rename(temporaryPath, this.path);
  }
}

function reviewKey(packageName: string, reviewId: string): string {
  return [packageName, reviewId].map(encodeURIComponent).join("|");
}
