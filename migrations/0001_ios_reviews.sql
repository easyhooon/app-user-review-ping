-- iOS 고객 리뷰 알림 Worker(src/ios-review-worker.ts)가 쓰는 상태. 두 Worker(반다라트·여비)가 app_id로 나눠 쓴다.
-- review_apps에 행이 있으면 기준점을 저장한 앱이다. lease는 같은 앱을 두 실행이 동시에 처리하지 않게 막는다.
CREATE TABLE review_apps (
  app_id TEXT PRIMARY KEY,
  lease_until INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT NOT NULL DEFAULT ''
);

-- revision은 리뷰 내용 지문(src/app-store-reviews.ts의 reviewRevision)이다. 바뀌면 "수정" 알림을 보낸다.
-- sending = 1이면 Discord 전송 결과를 확인하지 못한 행이다. 다시 보내지 않고 로그로 경고한다.
CREATE TABLE reviews (
  app_id TEXT NOT NULL,
  review_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  star_rating INTEGER NOT NULL,
  sending INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (app_id, review_id)
);
