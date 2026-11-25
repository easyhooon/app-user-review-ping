// 로컬 iOS 상태 파일(.data/*ios-state.json)을 D1 seed SQL로 바꾼다. Node API를 쓰지 않는 순수 함수다.
// 리뷰 본문·작성자는 넣지 않는다. Worker 판정에는 리뷰 ID, 내용 지문, 별점만 필요하다.

interface LocalState {
  version?: unknown;
  initializedPackages?: Record<string, unknown>;
  reviews?: Record<string, { revision?: unknown; starRating?: unknown }>;
}

export function seedSql(state: LocalState, packageName: string, appStoreId: string): { sql: string; reviews: number } {
  if (!/^\d{1,20}$/.test(appStoreId)) throw new Error("appStoreId는 숫자 문자열이어야 합니다.");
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
    // SQL 문자열에 그대로 넣으므로 형식을 좁게 검사한다.
    if (!/^[A-Za-z0-9-]{1,100}$/.test(reviewId)) throw new Error(`리뷰 ID 형식이 예상과 다릅니다: ${reviewId}`);
    if (typeof review.revision !== "string" || !/^[0-9a-f]{64}$/.test(review.revision)) {
      throw new Error(`리뷰 ${reviewId}에 revision이 없습니다. 로컬 폴러를 한 번 더 돌린 뒤 seed하세요.`);
    }
    if (!Number.isInteger(review.starRating) || (review.starRating as number) < 1 || (review.starRating as number) > 5) {
      throw new Error(`리뷰 ${reviewId}의 별점이 올바르지 않습니다.`);
    }
    values.push(`('${appStoreId}', '${reviewId}', '${review.revision}', ${review.starRating})`);
  }
  const statements = [`INSERT INTO review_apps (app_id) VALUES ('${appStoreId}');`];
  if (values.length > 0) {
    statements.push(`INSERT INTO reviews (app_id, review_id, revision, star_rating) VALUES\n${values.join(",\n")};`);
  }
  return { sql: `${statements.join("\n")}\n`, reviews: values.length };
}
