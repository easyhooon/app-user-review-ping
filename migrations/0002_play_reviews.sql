-- Google Play 고객 리뷰 알림 Worker(src/play-review-worker.ts)가 쓰는 상태. iOS 테이블(0001)과 나눠
-- Play 쪽 seed·되돌리기가 iOS 행을 건드리지 않게 한다. 한 Worker가 여러 앱을 package_name으로 나눠 쓴다.
-- play_review_apps에 행이 있으면 기준점을 저장한 앱이다. lease는 같은 앱을 두 실행이 동시에 처리하지 않게 막는다.
CREATE TABLE play_review_apps (
  package_name TEXT PRIMARY KEY,
  lease_until INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT NOT NULL DEFAULT ''
);

-- revision은 리뷰 내용 지문으로, Play 리뷰의 userComment.lastModified(ISO 8601, 밀리초)다.
-- 로컬 상태 파일의 lastModifiedAt과 같은 값이라 seed 뒤에도 같은 리뷰를 다시 알리지 않는다. 바뀌면 "수정" 알림을 보낸다.
-- sending = 1이면 Discord 전송 결과를 확인하지 못한 행이다. 다시 보내지 않고 로그로 경고한다.
CREATE TABLE play_reviews (
  package_name TEXT NOT NULL,
  review_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  star_rating INTEGER NOT NULL,
  sending INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (package_name, review_id)
);
