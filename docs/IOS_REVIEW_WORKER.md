# iOS 고객 리뷰 Cloudflare Worker 운영

2026-11-25부터 반다라트·여비 iOS 고객 리뷰 알림은 Cloudflare Worker가 담당합니다. 2026-12-05에 키꾸·RemoteScreen iOS를 더했습니다. 로컬 `pnpm ios:watch`(launchd)는 Worker 장애 때 되살릴 대체 경로로 남겨 둡니다. Google Play 리뷰 알림은 [PLAY_REVIEW_WORKER.md](PLAY_REVIEW_WORKER.md)를 보세요. 무료 플랜 Cron 한도 때문에 iOS Worker도 자체 Cron 대신 리뷰 스케줄러가 호출합니다([REVIEW_SCHEDULER.md](REVIEW_SCHEDULER.md)).

## 구성

| 구성 | 반다라트 | 여비 | 키꾸 | RemoteScreen |
| --- | --- | --- | --- | --- |
| Worker | `bandalart-ios-review-ping` | `yeobee-ios-review-ping` | `kiku-ios-review-ping` | `remotescreen-ios-review-ping` |
| 설정 | `wrangler.bandalart-ios-reviews.jsonc` | `wrangler.yeobee-ios-reviews.jsonc` | `wrangler.kiku-ios-reviews.jsonc` | `wrangler.remotescreen-ios-reviews.jsonc` |
| App Store ID | `6743101965` | `6475346701` | `6839604924` | `6834323738` |
| Apple 키 | 팀 키(`team`) | 개인 키(`individual`) | TeamEntry 팀 키(`team`) | TeamEntry 팀 키(`team`) |
| 비밀값 | `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER_ID`, `APP_STORE_CONNECT_PRIVATE_KEY`, `DISCORD_WEBHOOK_URL` | `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_PRIVATE_KEY`, `DISCORD_WEBHOOK_URL` | 반다라트와 같음 | 반다라트와 같음 |

- 키꾸·RemoteScreen은 로컬 폴러를 거치지 않고 Worker로 바로 시작했습니다. seed가 없으므로 첫 호출이 기준점 실행(`baseline=true`, 알림 없음)이고, 그 뒤 리뷰부터 알립니다. RemoteScreen은 iOS·Mac이 한 App Store 앱(유니버설 구입)이라 Mac 리뷰도 이 Worker로 옵니다.

- 실행: 15분마다. 로컬 `pollIntervalSeconds: 900`과 같습니다. Apple 웹훅에는 고객 리뷰 이벤트가 없어 주기 조회만 합니다. 처음에는 Worker마다 자체 Cron(`*/15`)이었고, 스케줄러로 옮긴 뒤에는 `triggers.crons: []`이고 스케줄러가 Service Binding으로 `POST /poll`을 호출합니다(공개 주소 없음, `preview_urls: false`).
- D1: 두 Worker가 `app-user-review-ping` 데이터베이스 하나를 `app_id`로 나눠 씁니다. `review_apps`(기준점 저장 여부, lease), `reviews`(리뷰 ID, 내용 지문, 별점, 전송 중 표시). 스키마는 `migrations/0001_ios_reviews.sql`입니다.
- Worker를 앱마다 둔 이유: 두 앱은 Apple 키 종류(팀/개인)와 Discord 채널이 다릅니다. 한 Worker에 묶으면 키·웹훅 쌍을 JSON 비밀값으로 관리해야 하고, 한 앱의 키 오류가 다른 앱 실행에 섞입니다. 코드는 같고 설정 파일만 다릅니다.
- 공개 URL은 열지 않습니다(`workers_dev: false`).

## 동작

로컬 폴러와 같습니다.

- 앱별 첫 실행은 지금 있는 리뷰를 기준점으로만 저장하고 보내지 않습니다. 운영 Worker는 로컬 상태 파일을 seed해서 이어받았으므로 기준점 실행이 없습니다.
- 처음 보는 리뷰 ID는 "새 사용자 리뷰", 내용 지문(작성 시각·별점·제목·본문의 SHA-256)이 바뀐 리뷰는 "사용자 리뷰 수정"으로 알립니다. 메시지 형식은 `src/review-message.ts`로 로컬과 같습니다. Discord 2000자를 넘으면 본문을 줄입니다.
- 오래된 리뷰부터 보내고, 한 실행에 10건까지만 보냅니다. 무료 플랜은 실행당 D1 쿼리가 50개이고 알림 1건에 3개를 씁니다. 남은 알림은 다음 Cron이 보내며 로그에 `다음 실행으로 미룹니다`가 찍힙니다.

같은 알림을 두 번 보내지 않도록 다음 규칙을 둡니다.

- 앱별 lease(120초)를 잡은 실행만 처리합니다. 겹친 실행은 `skipped=true`로 끝납니다. 알림마다 lease를 연장하고, 뺏겼으면 멈춥니다.
- 보내기 전에 새 지문과 `sending = 1`을 기록하고, 성공하면 `sending = 0`으로 바꿉니다.
- Discord가 4xx(429 포함)로 거절했을 때만 이전 상태로 되돌려 다음 실행에서 다시 보냅니다. 새 리뷰는 행을 지우고, 수정 리뷰는 이전 지문과 별점으로 복원합니다.
  - 429(속도 제한): 남은 알림을 다음 실행으로 미룹니다. 실패로 치지 않습니다.
  - 400·413: 그 리뷰만 되돌리고 다음 리뷰를 계속 보낸 뒤, 실행을 실패로 기록합니다. 한 리뷰가 뒤 리뷰를 막지 않게 하려는 것입니다.
  - 401·403·404 등: 웹훅 자체 문제로 보고 그 자리에서 멈춥니다.
- 웹훅 주소 형식(`https://discord.com/api/webhooks/...`)은 조회 전에 검사합니다.
- 타임아웃·네트워크 오류·5xx는 실제로 게시됐을 수 있어 다시 보내지 않습니다.

그 대가로 전송 도중 끊기고 Discord도 받지 못한 알림은 빠지고 `sending = 1`로 남습니다. 다음 실행 로그에 `전송 확인 안 된 리뷰(SENDING)` 경고가 찍힙니다. 확인 쿼리:

```bash
npx wrangler d1 execute app-user-review-ping --remote -c wrangler.yeobee-ios-reviews.jsonc --command "SELECT * FROM reviews WHERE sending = 1"
```

## 로그와 배포

```bash
npx wrangler tail bandalart-ios-review-ping
```

```bash
npx wrangler tail yeobee-ios-review-ping
```

정상 실행 로그는 `여비 iOS cron reviews=45 notifications=0 deferred=0 baseline=false skipped=false` 형태입니다. 실패는 `cron poll failed`로 찍히고 다음 Cron이 다시 조회합니다.

코드를 바꾼 뒤에는 `pnpm check`와 `npx wrangler deploy --dry-run -c <설정>`을 통과시키고 iOS Worker를 모두 배포합니다.

```bash
npx wrangler deploy -c wrangler.bandalart-ios-reviews.jsonc
```

```bash
npx wrangler deploy -c wrangler.yeobee-ios-reviews.jsonc
```

```bash
npx wrangler deploy -c wrangler.kiku-ios-reviews.jsonc
```

```bash
npx wrangler deploy -c wrangler.remotescreen-ios-reviews.jsonc
```

비밀값은 화면에 출력하지 않고 stdin으로 넣습니다. 예: `.p8` 키를 바꿀 때

```bash
npx wrangler secret put APP_STORE_CONNECT_PRIVATE_KEY -c wrangler.yeobee-ios-reviews.jsonc < /절대/경로/AuthKey_XXXX.p8
```

## 처음 이전한 순서 (기록)

1. 로컬 launchd 중지: `launchctl bootout gui/$(id -u)/com.easyhooon.<app>.ios-user-review-ping`, plist를 `~/Library/LaunchAgents/disabled/`로 이동
2. 로그 마지막 줄이 `apps=1 reviews=... notifications=...` 완료 줄인지 확인합니다. 로컬 폴러는 실행이 끝날 때만 상태를 저장하므로, 조회 도중 멈췄다면 이미 보낸 리뷰가 스냅샷에 없을 수 있습니다.
3. 중지 후 상태 스냅샷으로 seed SQL 생성: `pnpm ios:seed ios.watch.config.json .data/seed-bandalart-ios.sql`, `pnpm ios:seed yeobee.ios.watch.config.json .data/seed-yeobee-ios.sql`
4. D1 생성, 마이그레이션·seed 적용: `npx wrangler d1 migrations apply app-user-review-ping --remote -c <설정>`, `npx wrangler d1 execute app-user-review-ping --remote -c <설정> --file .data/seed-*.sql`. seed SQL은 리뷰 행을 먼저, 기준점 표시를 마지막에 넣습니다. 일부만 적용되면 Worker가 기준점 실행으로 빠져 알림 없이 끝납니다
5. `wrangler deploy`, 비밀값 `wrangler secret put`
6. `wrangler tail`로 첫 Cron이 `notifications=0`인지 확인

## 로컬로 되돌리기

Worker 장애가 길어지면 로컬 폴러를 되살립니다. 두 경로를 동시에 켜지 않습니다(같은 리뷰를 양쪽에서 보냅니다).

1. Worker Cron 끄기: 설정의 `triggers.crons`를 `[]`로 바꿔 배포하거나, 대시보드에서 Cron Trigger를 지웁니다.
2. 로컬 상태 파일(`.data/ios-state.json`, `.data/yeobee-ios-state.json`)은 이전 시점 이후 리뷰를 모릅니다. 그 사이 리뷰가 한 번씩 다시 알려질 수 있습니다. 다시 알리지 않으려면 D1의 `reviews`를 기준으로 상태 파일을 맞추거나, 상태 파일을 지워 첫 실행을 기준점으로 만듭니다(이 경우 끊긴 동안의 새 리뷰는 알리지 않습니다).
3. plist를 되돌리고 켭니다.

```bash
mv ~/Library/LaunchAgents/disabled/com.easyhooon.yeobee.ios-user-review-ping.plist ~/Library/LaunchAgents/
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.easyhooon.yeobee.ios-user-review-ping.plist
```

반다라트는 `com.easyhooon.bandalart.ios-user-review-ping.plist`로 같은 순서를 따릅니다.

### 선택: Discord 원문과 한국어 번역

App Store Connect 리뷰 API에는 번역 옵션이 없습니다. 기본 동작은 기존과 같은 원문 알림입니다. 앱별 Worker에서 **별도 승인 후에만** Google Cloud Translation Basic v2의 제한된 API 키를 `REVIEW_TRANSLATION_API_KEY` 비밀값으로 등록합니다. 이 기능은 Cloud Translation 서비스 활성화, API 키 제한, 사용량 한도 및 비용 확인이 필요합니다.

- 기존 채널과 알림 템플릿에 원문·한국어 번역을 함께 붙입니다. 알림을 보낼 리뷰의 제목·본문만 번역에 사용하며 닉네임, 리뷰 ID, 앱 정보, 웹훅 정보는 제외합니다. 한글만 있는 리뷰, 링크·연락처 등 민감 패턴이 있는 문장과 5,000자를 넘는 문장은 요청을 건너뜁니다. 패턴 검사가 모든 개인정보를 걸러내지는 않으므로 배포 전에 번역 서비스로의 전송 범위를 검토합니다.
- 자동 감지 결과가 한국어이거나 번역을 받지 못하면 원문만 보냅니다. 번역문은 DB나 로그에 남기지 않습니다.
- 비활성화는 Worker의 이 비밀값을 제거하면 됩니다. 기존 알림이나 상태 테이블을 바꾸지 않으며, 로컬 대체 폴러는 원문을 유지합니다.

[App Store 리뷰 API](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps-_id_-customerreviews) · [Google 번역 API](https://docs.cloud.google.com/translate/docs/reference/rest/v2/translate)
