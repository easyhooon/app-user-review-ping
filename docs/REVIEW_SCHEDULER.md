# 리뷰 알림 스케줄러 (Cron 하나로 리뷰 Worker 호출)

Cloudflare 무료 플랜은 Cron Trigger가 **계정당 5개**입니다. 이 계정에는 테스트플라이트, Play 심사, AdMob 알림도 Cron을 써야 합니다. 그래서 리뷰 알림 전체(iOS 4개 앱, Play 3개 앱)는 Cron 하나를 씁니다. 스케줄러 Worker `review-ping-scheduler`가 15분마다 리뷰 Worker들을 Service Binding으로 호출합니다.

```text
Cron (review-ping-scheduler)
  ├─ YEOBEE_IOS    POST /poll                 → yeobee-ios-review-ping
  ├─ BANDALART_IOS POST /poll                 → bandalart-ios-review-ping
  ├─ KIKU_IOS      POST /poll                 → kiku-ios-review-ping
  ├─ REMOTESCREEN_IOS POST /poll              → remotescreen-ios-review-ping
  ├─ PLAY          POST /com.yeobee           → play-user-review-ping
  ├─ PLAY          POST /com.nexters.bandalart → play-user-review-ping
  └─ PLAY          POST /io.github.teamentry.kiku → play-user-review-ping
```

| 구성 | 값 |
| --- | --- |
| 스케줄러 | `review-ping-scheduler` (설정 `wrangler.review-scheduler.jsonc`, 코드 `src/review-scheduler.ts`) |
| 호출 대상 | `TARGETS` 변수(바인딩 이름과 경로). 바인딩은 `services`에 선언 |
| 호출받는 Worker | iOS: [IOS_REVIEW_WORKER.md](IOS_REVIEW_WORKER.md), Play: [PLAY_REVIEW_WORKER.md](PLAY_REVIEW_WORKER.md) |

- 스케줄러는 상태가 없습니다. 같은 알림을 두 번 보내지 않는 일은 호출받는 Worker의 앱별 lease와 SENDING 기록이 맡습니다. 그래서 같은 앱이 겹쳐 호출돼도(스케줄러와 옛 Cron, 수동 실행) 한쪽은 `skipped=true`로 끝납니다.
- 호출은 동시에 하고, 한 대상이 실패해도 나머지는 그대로 돕니다. 실패는 모아서 스케줄러 실행 실패로 남깁니다.
- 호출받는 Worker는 `fetch`가 `POST`만 받고, 공개 주소가 없습니다(`workers_dev: false`, `preview_urls: false`, 경로 없음). Service Binding으로만 닿습니다.
- 호출받는 Worker는 작업이 끝날 때까지 기다린 뒤 200(성공) 또는 500(오류 메시지)을 돌려줍니다.

## 무료 플랜 한도

Cloudflare 문서(2026-11 확인)와 이 구조에 해당하는 값입니다.

- Cron Trigger: 계정당 5개. 리뷰 알림은 스케줄러 1개만 씁니다.
- Worker 수: 계정당 100개.
- Service Binding 호출은 호출하는 쪽 하위 요청 50개에 1개씩 들어갑니다. 스케줄러는 6개를 씁니다. 한 요청 사슬의 Worker 호출은 32개까지입니다.
- CPU: Cron 실행당 10ms. 문서는 Service Binding으로 호출받은 Worker의 CPU를 호출마다 따로 제한하는지 분명히 적지 않습니다(과금은 합산이라고 적습니다). 이전할 때 실측해 확인합니다(아래 "측정").
- 호출받는 Worker 안에서 하위 요청·D1 쿼리 50개 한도가 호출마다 따로인지도 문서가 분명하지 않습니다. Play Worker는 자기 요청을 50개 예산으로 셉니다. iOS Worker는 알림 10건 상한으로 34개 안에 듭니다. 한도가 사슬 전체로 묶여 있고 리뷰가 한꺼번에 몰리면, 보내는 도중 끊긴 알림이 SENDING으로 남을 수 있습니다(누락이지 중복은 아닙니다).

## 측정 (2026-11-25 이전 때)

`wrangler tail --format json`의 `cpuTime`(ms)입니다. 모두 `outcome: ok`였고 알림은 0건이었습니다.

| Worker | 자체 Cron(08:45, 09:00) | 스케줄러 호출(08:52, 09:07) |
| --- | --- | --- |
| `review-ping-scheduler` | - | 3, 0 |
| `yeobee-ios-review-ping` | 6, 8 | 10, 6 |
| `bandalart-ios-review-ping` | 9, 7 | 8, 4 |
| `play-user-review-ping` `/com.yeobee` | - | 8, 6 |
| `play-user-review-ping` `/com.nexters.bandalart` | - | 17, 4 |

- 한 스케줄러 실행에서 호출받은 Worker들의 CPU 합은 08:52에 46ms였는데 모두 성공했습니다. 호출받는 Worker의 CPU 한도는 호출마다 따로 적용됩니다. 한 Worker에 합쳤다면 10ms를 넘었을 것입니다.
- Play 반다라트 첫 호출 17ms는 첫 실행(콜드 스타트, 키 가져오기)이고 두 번째는 4ms였습니다. 여비 iOS도 10ms 근처라, `exceededCpu`가 보이면 먼저 이 두 Worker를 봅니다.
- 이전 뒤 계정 Cron은 3개입니다(`yeobee-testflight-ping`, `admob-revenue-ping`, `review-ping-scheduler`).

## 로그

스케줄러 하나가 멈추면 리뷰 알림이 모두 멈춥니다. 실패를 따로 알리는 경로는 없고 tail과 대시보드 로그에만 남습니다. 리뷰 알림이 한동안 없으면 스케줄러 로그를 먼저 봅니다.

```bash
npx wrangler tail review-ping-scheduler
```

정상 실행은 대상마다 `YEOBEE_IOS/poll ok`처럼 한 줄씩 찍힙니다. 실패는 `PLAY/com.yeobee 실패: HTTP 500 ...`처럼 찍히고, 자세한 원인은 호출받는 Worker의 tail에 있습니다.

## 이전 순서 (2026-11-25 완료)

전제: iOS 리뷰 Worker 2개(`*/15`)가 이미 운영 중이고, Play 리뷰는 로컬 launchd 2개로 돕니다. 각 단계는 실패해도 알림이 두 번 가지 않습니다. 겹치면 lease가 막고, 빈 시간은 다음 호출이 메웁니다(리뷰는 API에 남아 있습니다. Play는 7일).

1. Play 로컬 launchd 중지, seed SQL 생성, 마이그레이션 0002, seed 적용([PLAY_REVIEW_WORKER.md](PLAY_REVIEW_WORKER.md) 1~5단계)
2. Play Worker 배포(Cron 없음)와 비밀값 4개 등록
3. iOS Worker 2개를 `fetch`가 들어간 코드로 다시 배포합니다. 자체 Cron(`*/15`)은 아직 켜 둡니다.
4. 스케줄러 배포. 이 기간에는 iOS 자체 Cron과 같은 분에 겹치지 않게 `7-59/15`로 둡니다. Cron은 3개에서 4개가 됩니다.
5. 측정: 스케줄러 실행 2회 이상에서 네 호출이 모두 `ok`인지, 호출받는 Worker마다 `exceededCpu`가 없는지 확인합니다. iOS는 자체 Cron이 먼저 돌아 스케줄러 호출이 실제 조회를 하는지(`skipped=false`)도 봅니다.
6. iOS Worker 2개의 `triggers.crons`를 `[]`로 바꿔 다시 배포합니다(Cron 4개에서 2개). 스케줄러 Cron을 `*/15 * * * *`로 바꿔 다시 배포합니다.
7. Cron 목록을 확인합니다. 리뷰 쪽은 `review-ping-scheduler` 하나여야 합니다.

## 되돌리기

- iOS 쪽만 되돌릴 때: iOS Worker 설정의 `triggers.crons`를 `["*/15 * * * *"]`로 되돌려 배포하고, 스케줄러 `TARGETS`에서 iOS 항목만 빼서 다시 배포합니다. Cron 슬롯이 남아 있는지 먼저 확인합니다.
- 스케줄러 Cron을 끄면 Play Worker는 자체 Cron이 없어 조회가 완전히 멈춥니다. 끌 때는 같은 단계에서 [PLAY_REVIEW_WORKER.md](PLAY_REVIEW_WORKER.md)의 "로컬로 되돌리기"도 합니다. 7일 넘게 멈추면 그동안의 Play 리뷰는 알림이 영영 가지 않습니다.
- Play만 로컬로 되돌리는 방법은 [PLAY_REVIEW_WORKER.md](PLAY_REVIEW_WORKER.md)의 "로컬로 되돌리기"를 봅니다.
