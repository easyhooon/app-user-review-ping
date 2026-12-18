# Google Play 고객 리뷰 Cloudflare Worker 운영

여비·반다라트 Google Play 고객 리뷰 알림은 Cloudflare Worker `play-user-review-ping`이 담당합니다. 자체 Cron은 없고, 리뷰 스케줄러가 15분마다 앱별로 호출합니다([REVIEW_SCHEDULER.md](REVIEW_SCHEDULER.md)). 로컬 `pnpm watch`(launchd)는 Worker 장애 때 되살릴 대체 경로로 남겨 둡니다. iOS 리뷰 Worker는 [IOS_REVIEW_WORKER.md](IOS_REVIEW_WORKER.md)를 보세요.

## 구성

| 구성 | 값 |
| --- | --- |
| Worker | `play-user-review-ping` (설정 `wrangler.play-reviews.jsonc`, 코드 `src/play-review-worker.ts`) |
| 앱 | `PLAY_APPS` 변수: `com.yeobee`(접두어 `YEOBEE`), `com.nexters.bandalart`(접두어 `BANDALART`), `io.github.teamentry.kiku`(접두어 `KIKU`), `com.sharing.screen.android`(접두어 `REMOTESCREEN`), `io.github.teamentry.musicstatics`(접두어 `MUSICSTATICS`) |
| 비밀값 | `<접두어>_GOOGLE_SERVICE_ACCOUNT_JSON`(서비스 계정 JSON 키 파일 내용), `<접두어>_DISCORD_WEBHOOK_URL` |
| 서비스 계정 | 여비 `yeobeeios` 프로젝트, 반다라트 `bandalart-396909` 프로젝트. 로컬과 같은 키 파일 |
| 호출 | 스케줄러 `review-ping-scheduler`가 Service Binding으로 `POST /com.yeobee`, `POST /com.nexters.bandalart`를 따로 호출. 15분마다로 로컬 `pollIntervalSeconds: 900`과 같습니다. Play에는 리뷰 웹훅이 없습니다 |
| D1 | `app-user-review-ping`의 `play_review_apps`(기준점 저장 여부, 앱별 lease), `play_reviews`(리뷰 ID, 내용 지문, 별점, 전송 중 표시). 스키마 `migrations/0002_play_reviews.sql` |

- 앱 둘을 Worker 하나에 두고 앱마다 따로 호출하는 이유: 코드와 D1은 같고 키·채널만 다릅니다. 앱마다 호출이 따로라 실행당 CPU 10ms·요청 50개 한도도 앱마다 받고, 한 앱의 오류(키, Google, Discord, 비밀값 누락)는 그 호출만 실패합니다.
- D1은 iOS 리뷰와 같은 데이터베이스를 쓰되 테이블을 나눴습니다. 무료 플랜 DB는 계정당 10개라 저장소당 하나로 두고, 테이블을 나눠 Play 쪽 seed나 되돌리기가 iOS 행을 건드리지 않게 했습니다.
- 공개 URL은 열지 않습니다(`workers_dev: false`, `preview_urls: false`, 경로 없음). `fetch`는 Service Binding으로만 닿고 `POST`만 받습니다.
- 인증은 `google-auth-library` 대신 `src/google-jwt.ts`가 WebCrypto RS256으로 JWT를 서명해 `https://oauth2.googleapis.com/token`에서 access token을 받습니다(scope `androidpublisher`). store-release-review-ping 저장소의 같은 파일을 복사한 것입니다.

키꾸는 2026-12-05부터 스케줄러 `TARGETS`에 있습니다. 비밀값 `KIKU_GOOGLE_SERVICE_ACCOUNT_JSON`(secrets의 `android/io.github.teamentry.kiku/play-service-account.json.age`)과 `KIKU_DISCORD_WEBHOOK_URL`을 넣기 전까지 키꾸 호출만 실패하고 다른 앱은 영향을 받지 않습니다. RemoteScreen은 아직 Play에 출시하지 않아 `PLAY_APPS`에만 있습니다. 출시하면 서비스 계정에 Play Console 리뷰 권한을 주고, `REMOTESCREEN_*` 비밀값 2개를 넣은 뒤, 스케줄러 `TARGETS`에 `{"binding":"PLAY","path":"/com.sharing.screen.android"}`를 더해 배포합니다. 첫 호출은 기준점 실행입니다.

## 동작

로컬 폴러와 같습니다.

- Play Reviews API는 최근 7일 안에 작성·수정된 리뷰만 줍니다. 7일이 지난 리뷰는 목록에서 빠지지만 D1 행은 남습니다.
- 앱별 첫 실행은 지금 있는 리뷰를 기준점으로만 저장하고 보내지 않습니다. 운영 Worker는 로컬 상태 파일을 seed해서 이어받았으므로 기준점 실행이 없습니다.
- 처음 보는 리뷰 ID는 "새 사용자 리뷰", 내용 지문(사용자 댓글의 `lastModified`, 로컬 상태 파일의 `lastModifiedAt`과 같은 ISO 문자열)이 바뀐 리뷰는 "사용자 리뷰 수정"으로 알립니다. 메시지 형식은 `src/review-message.ts`로 로컬과 같습니다(`[여비 · Android]`, `[반다라트 · Android]`). Discord 2000자를 넘으면 본문을 줄입니다.
- 오래된 리뷰부터 보냅니다. 페이지 경계가 밀려 같은 리뷰가 두 번 오면 하나만 남깁니다.
- 무료 플랜은 실행당 하위 요청 50개, D1 쿼리 50개라, 둘을 합쳐 50개 예산으로 셉니다. 앱 하나를 조회하는 데 6개, 알림 1건에 4개(lease 연장, SENDING 기록, Discord, 확정)를 써서 한 번에 약 10건을 보냅니다. 남은 알림은 다음 호출이 보내며 로그에 `다음 실행으로 미룹니다`가 찍힙니다.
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

정상 실행은 호출마다 `com.yeobee reviews=0 notifications=0 deferred=0 baseline=false skipped=false` 한 줄이 찍힙니다. 실패는 `<패키지> 리뷰 처리 실패`와 `Play review poll failed`로 찍히고, 스케줄러 로그에 `PLAY/<패키지> 실패`가 남습니다. 다음 호출이 다시 조회합니다. `wrangler tail --format json`의 `outcome`이 `exceededCpu`가 아닌지도 봅니다.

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

전체 순서(iOS Cron 정리 포함)는 [REVIEW_SCHEDULER.md](REVIEW_SCHEDULER.md)의 "이전 순서"를 따릅니다. Play 쪽 단계는 이렇습니다.

1. 로컬 launchd 중지는 실행 사이에 합니다. 로컬 폴러는 실행이 성공해야 상태 파일을 저장하므로, 실행 도중 멈추면 이미 보낸 알림이 스냅샷에 없어 Worker가 다시 보냅니다.
   - out.log(`.data/yeobee-play.out.log`, `BandalartAlerts/reviews.out.log`)에 새 완료 줄(`apps=1 reviews=... notifications=...`)이 찍힌 직후에 멈춥니다. 다음 실행은 900초 뒤입니다.
   - `launchctl bootout gui/$(id -u)/com.easyhooon.yeobee.play-user-review-ping`, `launchctl bootout gui/$(id -u)/com.easyhooon.bandalart.app-user-review-ping`. plist를 `~/Library/LaunchAgents/disabled/`로 옮깁니다.
2. 멈춘 뒤 앱마다 확인합니다. 하나라도 어긋나면 seed하지 말고 원인을 봅니다.
   - out.log 마지막 완료 줄 시각이 err.log(`.data/yeobee-play.err.log`, `BandalartAlerts/reviews.err.log`)의 마지막 `poll failed` 시각보다 늦습니다. 실패는 err.log에만 남아, 실패한 실행이 보낸 알림은 상태 파일에 없습니다.
   - 상태 파일(`.data/state.json`, `BandalartAlerts/state/reviews.json`) 수정 시각이 마지막 완료 줄 시각과 같거나 늦습니다.
3. 중지 후 상태 스냅샷으로 seed SQL 생성(상대 `stateFile`은 설정 파일 위치 기준으로 읽습니다):
   - `pnpm play:seed /Users/medi/app-user-review-ping/watch.config.json <scratch>/seed-yeobee-play.sql`
   - `pnpm play:seed /Users/medi/Documents/Codex/BandalartAlerts/reviews.json <scratch>/seed-bandalart-play.sql`
4. 마이그레이션 적용: `npx wrangler d1 migrations apply app-user-review-ping --remote -c wrangler.play-reviews.jsonc`(0002만 적용됨)
5. seed 적용은 파일마다 한 번씩 합니다. 하나라도 빠지면 그 앱 첫 호출이 기준점 실행이 되어 중지 뒤 리뷰를 알림 없이 묻습니다.
   - `npx wrangler d1 execute app-user-review-ping --remote -c wrangler.play-reviews.jsonc --file <scratch>/seed-yeobee-play.sql`
   - `npx wrangler d1 execute app-user-review-ping --remote -c wrangler.play-reviews.jsonc --file <scratch>/seed-bandalart-play.sql`
   - 확인: `SELECT package_name FROM play_review_apps`가 두 줄인지 봅니다.
6. `wrangler deploy -c wrangler.play-reviews.jsonc`, 비밀값 4개 `wrangler secret put`. 비밀값이 다 들어가기 전에 호출되면 그 앱만 `비밀값(...)이 빠졌습니다`로 실패할 뿐 알림이나 D1 쓰기는 없습니다.
7. 스케줄러가 처음 호출했을 때 `wrangler tail play-user-review-ping`에서 두 앱 모두 `baseline=false`인지 확인합니다. `notifications`는 로컬을 멈춘 뒤 들어온 리뷰 수와 같아야 합니다(보통 0).

## 로컬로 되돌리기

Worker 장애가 길어지면 로컬 폴러를 되살립니다. 두 경로를 동시에 켜지 않습니다(같은 리뷰를 양쪽에서 보냅니다).

1. 스케줄러 `TARGETS`에서 `PLAY` 두 항목을 빼고 스케줄러를 다시 배포합니다(iOS는 계속 돕니다).
2. 로컬 상태 파일(`.data/state.json`, `BandalartAlerts/state/reviews.json`)은 이전 시점 이후 리뷰를 모릅니다. 최근 7일 안의 그 리뷰는 로컬이 다시 알립니다. 다시 알리지 않으려면 D1 행을 상태 파일에 합칩니다(아래). 상태 파일을 지워 첫 실행을 기준점으로 만들 수도 있지만, 그러면 끊긴 동안의 새 리뷰는 알리지 않습니다.

   ```bash
   npx wrangler d1 execute app-user-review-ping --remote -c wrangler.play-reviews.jsonc --json --command "SELECT package_name, review_id, revision, star_rating FROM play_reviews" > /tmp/play_reviews.json
   ```

   ```bash
   python3 -c 'import json,sys,urllib.parse as u;rows=json.load(open("/tmp/play_reviews.json"))[0]["results"];p,pkg=sys.argv[1:3];s=json.load(open(p));R=s["reviews"];[R.__setitem__(k,{**R.get(k,{"text":"","observedAt":r["revision"]}),"lastModifiedAt":r["revision"],"starRating":r["star_rating"]}) for r in rows if r["package_name"]==pkg for k in [u.quote(pkg,safe="!\x27()*")+"|"+u.quote(r["review_id"],safe="!\x27()*")]];json.dump(s,open(p,"w"),indent=2)' /Users/medi/app-user-review-ping/.data/state.json com.yeobee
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

### Discord 원문과 한국어 번역

신규·수정되어 실제 전송을 앞둔 리뷰만 [Google Play 내장 번역](https://developers.google.com/android-publisher/reply-to-reviews#translating-review-text)을 한국어로 조회합니다. 별도 번역 서비스로 본문을 보내지 않으며 기존 Play 인증을 그대로 씁니다. 동일 리뷰·수정 시각·별점과 원문이 맞는 번역만 붙입니다. 한국어 리뷰, 실패·시간 초과, 실행당 요청 한도에 근접한 경우 원문만 보냅니다. 기준점·중복 판단은 기존의 무번역 목록 응답을 사용하므로 최초 동기화나 이미 보낸 리뷰를 재전송하지 않습니다. 로컬 대체 폴러는 원문을 유지합니다.
