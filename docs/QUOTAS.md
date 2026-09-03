# API 범위와 요청량

## 조회 가능한 리뷰

Google Play Reply to Reviews API에는 다음 제약이 있다.

- 프로덕션 버전에서 작성된 리뷰만 조회된다.
- 텍스트 댓글이 있는 리뷰만 조회된다. 별점만 남긴 평가는 조회되지 않는다.
- 최근 1주일 안에 작성되거나 수정된 리뷰만 조회된다.
- 기본 페이지 크기는 10개이며 요청당 최대 100개까지 받을 수 있다.

워커는 페이지 크기를 100개로 요청하고 다음 페이지 토큰이 있으면 끝까지 조회한다. 1주일보다 오래된 리뷰 전체가 필요하면 Play Console에서 CSV를 내려받아야 한다.

## 할당량

Google의 Reply to Reviews 안내 문서에는 리뷰 조회 GET 요청이 앱별 시간당 200회로 명시되어 있다. 워커의 기본 900초 주기는 리뷰가 100개 이하인 앱에서 시간당 4회 요청을 사용한다.

```text
앱별 시간당 요청 수 = 3600 ÷ pollIntervalSeconds × 페이지 수
```

| 폴링 주기 | 1페이지일 때 앱별 시간당 요청 | 용도 |
|---|---:|---|
| 180초 | 20회 | 짧은 연동 테스트 |
| 900초 | 4회 | 권장 운영값 |
| 1,800초 | 2회 | 느린 알림 허용 시 |

최근 리뷰가 100개를 넘어 페이지가 두 개가 되면 요청 수도 두 배가 된다. 같은 앱을 감시하는 워커를 여러 대 실행해도 앱별 요청량이 합산되며, 알림도 중복될 수 있으므로 워커는 하나만 운영한다.

## 오류 복구

워커는 조회나 전송에 실패하면 다음 간격을 두 배로 늘리고 최대 3,600초까지 기다린다. 정상 실행 후 원래 주기로 돌아간다.

403 또는 429 오류가 반복되면 다음을 확인한다.

1. 같은 설정의 워커가 중복 실행 중인지 확인한다.
2. 한 주기의 페이지 수와 앱별 시간당 요청량을 계산한다.
3. Google Cloud Console에서 Google Play Android Developer API 사용량을 확인한다.
4. 서비스 계정에 대상 앱의 Reply to reviews 권한이 있는지 확인한다.
5. 필요하면 Google에 앱 할당량 증가를 요청한다.

## 공식 문서

- [Reply to Reviews API 안내와 제한](https://developers.google.com/android-publisher/reply-to-reviews)
- [`reviews.list` REST 명세](https://developers.google.com/android-publisher/api-ref/rest/v3/reviews/list)
- [Google Play Developer API 할당량](https://developers.google.com/android-publisher/quotas)
