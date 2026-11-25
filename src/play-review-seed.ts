// 로컬 Play 리뷰 상태 파일(src/state-store.ts 형식)을 D1 seed SQL로 바꾼다. Node API를 쓰지 않는 순수 함수다.
// 리뷰 본문·작성자는 넣지 않는다. Worker 판정에는 리뷰 ID, 내용 지문, 별점만 필요하다.

interface LocalState {
  version?: unknown;
  initializedPackages?: Record<string, unknown>;
  reviews?: Record<string, { revision?: unknown; lastModifiedAt?: unknown; starRating?: unknown }>;
}

const PACKAGE_NAME = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
// google-play-reviews.ts의 timestampToIso(Date#toISOString) 결과 모양
const ISO_MILLIS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SEED_REVISION = /^[0-9a-f]{64}$/;

export function playSeedSql(state: LocalState, packageName: string): { sql: string; reviews: number } {
  if (!PACKAGE_NAME.test(packageName)) throw new Error("packageName 형식이 올바르지 않습니다.");
  if (state.version !== 1 || !state.reviews || !state.initializedPackages) {
    throw new Error("상태 파일 형식이 version 1이 아닙니다.");
  }
  // 기준점을 잡지 않은 앱을 seed하면 Worker가 그 사이 리뷰를 알림 없이 기준점에 묻는다.
  if (state.initializedPackages[packageName] !== true) {
    throw new Error(`${packageName}은 로컬에서 기준점을 저장하지 않았습니다.`);
  }
  const prefix = `${encodeURIComponent(packageName)}|`;
  const values: string[] = [];
  for (const [key, review] of Object.entries(state.reviews)) {
    if (!key.startsWith(prefix)) continue;
    const reviewId = decodeURIComponent(key.slice(prefix.length));
    // SQL 문자열에 넣으므로 제어 문자를 막고 작은따옴표는 두 번 써서 이스케이프한다.
    if (!/^[\x21-\x7e]{1,200}$/.test(reviewId)) throw new Error(`리뷰 ID 형식이 예상과 다릅니다: ${reviewId}`);
    // 로컬 poller.ts는 revision이 있으면 revision, 없으면 lastModifiedAt을 지문으로 쓴다. Worker도 같다.
    const revision = review.revision ?? review.lastModifiedAt;
    if (typeof revision !== "string" || !(ISO_MILLIS.test(revision) || SEED_REVISION.test(revision))) {
      throw new Error(`리뷰 ${reviewId}의 lastModifiedAt 형식이 예상과 다릅니다.`);
    }
    if (!Number.isInteger(review.starRating) || (review.starRating as number) < 1 || (review.starRating as number) > 5) {
      throw new Error(`리뷰 ${reviewId}의 별점이 올바르지 않습니다.`);
    }
    values.push(`('${packageName}', '${reviewId.replaceAll("'", "''")}', '${revision}', ${review.starRating})`);
  }
  // 기준점 표시(play_review_apps)를 마지막에 넣는다. 파일 일부만 적용되면 Worker가 기준점 실행으로 빠져 알림 없이 끝난다.
  // 반대 순서면 "기준점은 있고 리뷰 행은 없음"이 되어 기존 리뷰가 전부 새 리뷰로 다시 나간다.
  const statements: string[] = [];
  if (values.length > 0) {
    statements.push(`INSERT INTO play_reviews (package_name, review_id, revision, star_rating) VALUES\n${values.join(",\n")};`);
  }
  statements.push(`INSERT INTO play_review_apps (package_name) VALUES ('${packageName}');`);
  return { sql: `${statements.join("\n")}\n`, reviews: values.length };
}
