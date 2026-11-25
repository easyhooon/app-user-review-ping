# Google Play 고객 리뷰 Cloudflare Worker 운영

여비·반다라트 Google Play 고객 리뷰 알림은 Cloudflare Worker `play-user-review-ping`이 담당합니다. 로컬 `pnpm watch`(launchd)는 Worker 장애 때 되살릴 대체 경로로 남겨 둡니다. iOS 리뷰 Worker는 [IOS_REVIEW_WORKER.md](IOS_REVIEW_WORKER.md)를 보세요.

## 구성

| 구성 | 값 |
| --- | --- |
| Worker | `play-user-review-ping` (설정 `wrangler.play-reviews.jsonc`, 코드 `src/play-review-worker.ts`) |
| 앱 | `PLAY_APPS` 변수: `com.yeobee`(접두어 `YEOBEE`), `com.nexters.bandalart`(접두어 `BANDALART`) |
| 비밀값 | `<접두어>_GOOGLE_SERVICE_ACCOUNT_JSON`(서비스 계정 JSON 키 파일 내용), `<접두어>_DISCORD_WEBHOOK_URL` |
| 서비스 계정 | 여비 `yeobeeios` 프로젝트, 반다라트 `bandalart-396909` 프로젝트. 로컬과 같은 키 파일 |
| Cron | 15분마다(`*/15 * * * *`). 로컬 `pollIntervalSeconds: 900`과 같습니다. Play에는 리뷰 웹훅이 없습니다 |
| D1 | `app-user-review-ping`의 `play_review_apps`(기준점 저장 여부, 앱별 lease), `play_reviews`(리뷰 ID, 내용 지문, 별점, 전송 중 표시). 스키마 `migrations/0002_play_reviews.sql` |

- 앱 둘을 Worker 하나로 처리하는 이유: 무료 플랜 Cron Trigger는 계정당 5개입니다. 앱마다 Worker를 두면 Cron 2개를 씁니다. 앱마다 키와 Discord 채널은 따로 쓰고, 한 앱의 오류(키, Google, Discord)는 그 앱에서만 실패로 끝나고 다른 앱은 계속 처리합니다.
- D1은 iOS 리뷰와 같은 데이터베이스를 쓰되 테이블을 나눴습니다. 무료 플랜 DB는 계정당 10개라 저장소당 하나로 두고, 테이블을 나눠 Play 쪽 seed나 되돌리기가 iOS 행을 건드리지 않게 했습니다.
- 공개 URL은 열지 않습니다(`workers_dev: false`).
- 인증은 `google-auth-library` 대신 `src/google-jwt.ts`가 WebCrypto RS256으로 JWT를 서명해 `https://oauth2.googleapis.com/token`에서 access token을 받습니다(scope `androidpublisher`). store-release-review-ping 저장소의 같은 파일을 복사한 것입니다.

## 동작

로컬 폴러와 같습니다.

- Play Reviews API는 최근 7일 안에 작성·수정된 리뷰만 줍니다. 7일이 지난 리뷰는 목록에서 빠지지만 D1 행은 남습니다.
- 앱별 첫 실행은 지금 있는 리뷰를 기준점으로만 저장하고 보내지 않습니다. 운영 Worker는 로컬 상태 파일을 seed해서 이어받았으므로 기준점 실행이 없습니다.
- 처음 보는 리뷰 ID는 "새 사용자 리뷰", 내용 지문(사용자 댓글의 `lastModified`, 로컬 상태 파일의 `lastModifiedAt`과 같은 ISO 문자열)이 바뀐 리뷰는 "사용자 리뷰 수정"으로 알립니다. 메시지 형식은 `src/review-message.ts`로 로컬과 같습니다(`[여비 · Android]`, `[반다라트 · Android]`). Discord 2000자를 넘으면 본문을 줄입니다.
- 오래된 리뷰부터 보냅니다. 무료 플랜은 실행당 하위 요청 50개, D1 쿼리 50개라, 둘을 합쳐 50개 예산으로 셉니다. 앱 하나를 조회하는 데 6개, 알림 1건에 4개(lease 연장, SENDING 기록, Discord, 확정)를 쓰고, 뒤 앱이 조회와 알림 1건을 할 몫을 남깁니다. 남은 알림은 다음 Cron이 보내며 로그에 `다음 실행으로 미룹니다`가 찍힙니다.
- Play Developer API 할당량: 리뷰 조회는 앱당 Cron마다 토큰 1회, 목록 1쪽(100건)입니다. 하루 96회로 로컬과 같고, 같은 Google Cloud 프로젝트를 쓰는 Play 심사 Worker와 합쳐도 기본 할당량보다 훨씬 적습니다.

같은 알림을 두 번 보내지 않도록 iOS 리뷰 Worker와 같은 규칙을 둡니다.

- 앱별 lease(120초)를 잡은 실행만 처리합니다. 겹친 실행은 그 앱만 `skipped=true`로 끝납니다. 알림마다 lease를 연장하고, 뺏겼으면 멈춥니다.
- 보내기 전에 새 지문과 `sending = 1`을 기록하고, 성공하면 `sending = 0`으로 바꿉니다.
- Discord가 4xx(429 포함)로 거절했을 때만 이전 상태로 되돌려 다음 실행에서 다시 보냅니다. 새 리뷰는 행을 지우고, 수정 리뷰는 이전 지문과 별점으로 복원합니다.
  - 429: 남은 알림을 다음 실행으로 미룹니다. 실패로 치지 않습니다.
  - 400·413: 그 리뷰만 되돌리고 다음 리뷰를 계속 보낸 뒤 그 앱을 실패로 기록합니다.
  - 401·403·404 등: 웹훅 자체 문제로 보고 그 앱을 멈춥니다.
- 웹훅 주소 형식과 서비스 계정 JSON은 조회 전에 검사합니다.
- 타임아웃·네트워크 오류·5xx는 실제로 게시됐을 수 있어 다시 보내지 않습니다. 그 알림은 `sending = 1`로 남고 다음 실행 로그에 `전송 확인 안 된 리뷰(SENDING)` 경고가 찍힙니다.

```bash
npx wrangler d1 execute app-user-review-ping --remote -c wrangler.play-reviews.jsonc --command "SELECT * FROM play_reviews WHERE sending = 1"
```

## 로그와 배포

```bash
npx wrangler tail play-user-review-ping
```

정상 실행은 앱마다 `com.yeobee reviews=0 notifications=0 deferred=0 baseline=false skipped=false` 한 줄씩 찍힙니다. 실패는 `<패키지> 리뷰 처리 실패`와 `Play review cron failed`로 찍히고 다음 Cron이 다시 조회합니다. 무료 플랜 Cron CPU 한도는 10ms라, `wrangler tail --format json`의 `outcome`이 `exceededCpu`가 아닌지도 봅니다(RSA 서명 2회).

코드를 바꾼 뒤에는 `pnpm check`와 `npx wrangler deploy --dry-run -c wrangler.play-reviews.jsonc`을 통과시키고 배포합니다.

```bash
npx wrangler deploy -c wrangler.play-reviews.jsonc
```

비밀값은 화면에 출력하지 않고 stdin으로 넣습니다.

```bash
npx wrangler secret put YEOBEE_GOOGLE_SERVICE_ACCOUNT_JSON -c wrangler.play-reviews.jsonc < /Users/medi/AndroidStudioProjects/YeoBee-Android/playstore/service-account-key.json
```

```bash
npx wrangler secret put BANDALART_GOOGLE_SERVICE_ACCOUNT_JSON -c wrangler.play-reviews.jsonc < /Users/medi/StudioProjects/Bandalart/playstore/service-account-key.json
```

Discord 웹훅은 로컬 env 파일의 값(여비 `.env`의 `DISCORD_WEBHOOK_URL`, 반다라트 `reviews.env`의 `BANDALART_REVIEW_WEBHOOK_URL`)을 화면에 찍지 않고 넘깁니다.

```bash
grep '^DISCORD_WEBHOOK_URL=' /Users/medi/app-user-review-ping/.env | cut -d= -f2- | tr -d '\n' | npx wrangler secret put YEOBEE_DISCORD_WEBHOOK_URL -c wrangler.play-reviews.jsonc
```

```bash
grep '^BANDALART_REVIEW_WEBHOOK_URL=' /Users/medi/Documents/Codex/BandalartAlerts/reviews.env | cut -d= -f2- | tr -d '\n' | npx wrangler secret put BANDALART_DISCORD_WEBHOOK_URL -c wrangler.play-reviews.jsonc
```

## 처음 이전하는 순서

1. 로컬 launchd 중지: `launchctl bootout gui/$(id -u)/com.easyhooon.yeobee.play-user-review-ping`, `launchctl bootout gui/$(id -u)/com.easyhooon.bandalart.app-user-review-ping`. plist를 `~/Library/LaunchAgents/disabled/`로 옮깁니다.
2. 두 로그(`.data/yeobee-play.out.log`, `BandalartAlerts/reviews.out.log`)의 마지막 줄이 `apps=1 reviews=... notifications=...` 완료 줄인지 확인합니다. 로컬 폴러는 실행이 끝날 때만 상태를 저장합니다.
3. 중지 후 상태 스냅샷으로 seed SQL 생성:
   - `pnpm play:seed /Users/medi/app-user-review-ping/watch.config.json .data/seed-yeobee-play.sql`
   - `pnpm play:seed /Users/medi/Documents/Codex/BandalartAlerts/reviews.json .data/seed-bandalart-play.sql`
4. 마이그레이션·seed 적용: `npx wrangler d1 migrations apply app-user-review-ping --remote -c wrangler.play-reviews.jsonc`(0002만 적용됨), `npx wrangler d1 execute app-user-review-ping --remote -c wrangler.play-reviews.jsonc --file .data/seed-*-play.sql`. seed SQL은 리뷰 행을 먼저, 기준점 표시를 마지막에 넣습니다.
5. `wrangler deploy`, 비밀값 4개 `wrangler secret put`. 비밀값이 다 들어가기 전에 Cron이 돌면 `비밀값(...)이 빠졌습니다`로 실패할 뿐 알림이나 D1 쓰기는 없습니다.
6. `wrangler tail`로 첫 Cron이 두 앱 모두 `baseline=false notifications=0`인지 확인합니다.

## 로컬로 되돌리기

Worker 장애가 길어지면 로컬 폴러를 되살립니다. 두 경로를 동시에 켜지 않습니다(같은 리뷰를 양쪽에서 보냅니다).

1. Worker Cron 끄기: 설정의 `triggers.crons`를 `[]`로 바꿔 배포하거나, 대시보드에서 Cron Trigger를 지웁니다.
2. 로컬 상태 파일(`.data/state.json`, `BandalartAlerts/state/reviews.json`)은 이전 시점 이후 리뷰를 모릅니다. 최근 7일 안의 그 리뷰는 로컬이 다시 알립니다. 다시 알리지 않으려면 D1 행을 상태 파일에 합칩니다(아래). 상태 파일을 지워 첫 실행을 기준점으로 만들 수도 있지만, 그러면 끊긴 동안의 새 리뷰는 알리지 않습니다.

   ```bash
   npx wrangler d1 execute app-user-review-ping --remote -c wrangler.play-reviews.jsonc --json --command "SELECT package_name, review_id, revision, star_rating FROM play_reviews" > /tmp/play_reviews.json
   ```

   ```bash
   python3 -c 'import json,sys,urllib.parse as u;rows=json.load(open("/tmp/play_reviews.json"))[0]["results"];p,pkg=sys.argv[1:3];s=json.load(open(p));R=s["reviews"];[R.__setitem__(k,{**R.get(k,{"text":"","observedAt":r["revision"]}),"lastModifiedAt":r["revision"],"starRating":r["star_rating"]}) for r in rows if r["package_name"]==pkg for k in [u.quote(pkg,safe="")+"|"+u.quote(r["review_id"],safe="")]];json.dump(s,open(p,"w"),indent=2)' /Users/medi/app-user-review-ping/.data/state.json com.yeobee
   ```

   반다라트는 `/Users/medi/Documents/Codex/BandalartAlerts/state/reviews.json com.nexters.bandalart`로 같은 명령을 씁니다. D1의 지문과 별점으로 덮어써, Worker가 이미 보낸 수정 알림도 다시 나가지 않습니다.
3. plist를 되돌리고 켭니다.

```bash
mv ~/Library/LaunchAgents/disabled/com.easyhooon.yeobee.play-user-review-ping.plist ~/Library/LaunchAgents/
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.easyhooon.yeobee.play-user-review-ping.plist
```

반다라트는 `com.easyhooon.bandalart.app-user-review-ping.plist`로 같은 순서를 따릅니다.
