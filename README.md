# App User Review Ping

모바일 앱 스토어에 새 사용자 리뷰가 등록되거나 기존 리뷰가 수정되면 Slack, Discord 또는 Teams로 알려주는 작은 알리미입니다.

Google Play 감시와 별도 실행 경로의 App Store Connect 고객 리뷰 감시를 지원합니다. iOS 실행 설정은 아래를 참고하세요.

> 2026-11-25부터 여비·반다라트 Google Play 리뷰 알림은 Cloudflare Worker `play-user-review-ping`이 담당합니다. 운영과 로컬로 되돌리는 방법은 [docs/PLAY_REVIEW_WORKER.md](docs/PLAY_REVIEW_WORKER.md)를 보세요. 아래 로컬 실행은 대체 경로입니다.

Google Play 앱 **릴리스 심사 상태**를 감시하는 [Google Play Release Review Ping](https://github.com/easyhooon/google-play-release-review-ping)과 달리, 이 저장소는 스토어 사용자가 남긴 **별점과 리뷰 내용**을 감시합니다.

```text
Google Play Reviews API ──> 신규·수정 비교 ──> Slack / Discord / Teams
                                  └────────> .data/state.json
```

## 감지하는 이벤트

| 이벤트 | 판정 기준 | 알림 내용 |
|---|---|---|
| 신규 리뷰 | 기준점 생성 후 처음 본 `reviewId` | 별점, 작성자, 내용, 언어, 앱 버전 |
| 수정 리뷰 | 같은 `reviewId`의 `lastModified` 변경 | 변경된 별점과 내용 |
| 동일 리뷰 | `reviewId`와 `lastModified`가 동일 | 알림 없음 |

첫 실행에서는 API가 반환하는 최근 리뷰를 기준점으로만 저장합니다. 기존 리뷰가 한꺼번에 전송되지 않으며, 이후 새로 등록되거나 수정된 리뷰부터 알립니다. 리뷰가 하나도 없는 앱도 초기화 여부를 저장하므로 첫 리뷰를 정상적으로 감지합니다.

## 1분 체험

Google 계정 없이 알림 모양을 확인할 수 있습니다.

```bash
pnpm install
pnpm demo
```

## 설치

Node.js 22 이상과 pnpm이 필요합니다.

```bash
pnpm install
cp watch.config.example.json watch.config.json
cp .env.example .env
```

`watch.config.json`에 감시할 패키지명을 적습니다.

```json
{
  "pollIntervalSeconds": 900,
  "stateFile": ".data/state.json",
  "apps": [
    {
      "packageName": "com.yourcompany.app"
    }
  ]
}
```

기본 주기는 900초입니다. 앱 한 개가 보통 한 페이지의 리뷰를 반환한다면 시간당 4회 요청합니다.

## Google Play API 준비

1. Google Cloud 프로젝트에서 Google Play Android Developer API를 활성화합니다.
2. 서비스 계정을 만듭니다.
3. Play Console의 **Users and permissions**에서 서비스 계정 이메일을 초대합니다.
4. 대상 앱에 **Reply to reviews(리뷰에 답글 달기)** 권한을 부여합니다.
5. 서비스 계정 JSON의 절대 경로를 `.env`의 `GOOGLE_APPLICATION_CREDENTIALS`에 적습니다.

이 워커는 리뷰를 조회만 하며 답글을 작성하지 않습니다. 다만 Google이 리뷰 조회와 답글 기능을 같은 권한으로 제공하므로 API 사용을 위해 해당 권한이 필요합니다. 서버에서는 JSON 파일 대신 Workload Identity 같은 키 없는 인증을 권장합니다. 자세한 기준은 [`docs/SECURITY.md`](docs/SECURITY.md)를 참고하세요.

## 알림 채널

앱별 설정이 없으면 `.env`의 전역 채널로 전송합니다. 여러 값을 설정하면 지정한 모든 채널로 전송합니다.

```dotenv
SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...
TEAMS_WEBHOOK_URL=https://example.webhook.office.com/...
```

아무것도 설정하지 않으면 콘솔에 메시지를 출력합니다.

앱별 채널을 분리하려면 `watch.config.json`에 웹훅 URL이 저장된 환경 변수 이름을 지정합니다.

```json
{
  "apps": [
    {
      "packageName": "com.example.personal",
      "discordWebhookEnv": "DISCORD_WEBHOOK_URL_PERSONAL"
    },
    {
      "packageName": "com.example.company",
      "slackWebhookEnv": "SLACK_WEBHOOK_URL_COMPANY",
      "teamsWebhookEnv": "TEAMS_WEBHOOK_URL_COMPANY"
    }
  ]
}
```

`.env`에는 각 앱의 실제 URL을 저장합니다.

```dotenv
DISCORD_WEBHOOK_URL_PERSONAL=https://discord.com/api/webhooks/...
SLACK_WEBHOOK_URL_COMPANY=https://hooks.slack.com/services/...
TEAMS_WEBHOOK_URL_COMPANY=https://example.webhook.office.com/...
```

앱에 `slackWebhookEnv`, `discordWebhookEnv` 또는 `teamsWebhookEnv`가 하나라도 있으면 해당 앱은 지정한 채널만 사용합니다. 지정한 환경 변수가 없으면 워커가 시작 단계에서 오류를 출력합니다.

Teams에는 Adaptive Card 형식으로 전송합니다. 새 Teams 연동에는 URL만으로 요청을 받는 Workflows 웹훅을 사용하세요.

## 실행

한 번만 조회:

```bash
pnpm once
```

설정한 간격으로 계속 감시:

```bash
pnpm watch
```

다른 설정 파일은 환경 변수로 지정할 수 있습니다.

```bash
APP_USER_REVIEW_PING_CONFIG=/path/to/team.config.json pnpm watch
```

기존 `PLAY_USER_REVIEW_PING_CONFIG`도 하위 호환을 위해 계속 지원합니다.

워커는 결과를 `apps=1 reviews=3 notifications=1` 형식으로 출력합니다. 웹훅 전송이 실패하면 해당 실행의 상태를 저장하지 않아 다음 폴링에서 다시 시도합니다. 여러 채널 중 일부만 성공한 경우 성공한 채널에도 재시도 알림이 중복 도착할 수 있습니다.

상태 파일을 유지할 수 있는 랩탑, 홈서버, NAS 또는 작은 VM에서 실행하면 됩니다. 운영 방법은 [`docs/OPERATIONS.md`](docs/OPERATIONS.md)를 참고하세요.

## 검증

```bash
pnpm check
```

## Google API 제약

- 프로덕션 버전의 리뷰만 조회할 수 있습니다.
- 텍스트 댓글이 포함된 리뷰만 API에 나타납니다. 별점만 남긴 평가는 감지할 수 없습니다.
- 최근 1주일 안에 작성되거나 수정된 리뷰만 API로 조회할 수 있습니다.
- API는 웹훅을 제공하지 않으므로 폴링합니다.
- 앱별 GET 요청 한도는 시간당 200회입니다.

세부 범위는 [`docs/MVP.md`](docs/MVP.md), 구조는 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), API 제약과 요청량은 [`docs/QUOTAS.md`](docs/QUOTAS.md)에서 확인할 수 있습니다.

공식 문서: [Reply to Reviews API](https://developers.google.com/android-publisher/reply-to-reviews), [`reviews.list`](https://developers.google.com/android-publisher/api-ref/rest/v3/reviews/list)

## 반다라트 iOS 준비

> 2026-11-25부터 반다라트·여비 iOS 리뷰 알림은 Cloudflare Worker가 담당합니다(2026-12-05부터 키꾸·RemoteScreen iOS 포함). 운영과 로컬로 되돌리는 방법은 [docs/IOS_REVIEW_WORKER.md](docs/IOS_REVIEW_WORKER.md)를 보세요. 아래 로컬 실행은 대체 경로입니다.

`ios.watch.config.example.json`은 App Store ID `6743101965`의 **예시**입니다. 별도의 `ios.watch.config.json`으로 복사하고, `discordWebhookEnv`에는 iOS용 Discord 환경 변수 **이름**을 적으세요. 실제 웹훅 URL은 설정 JSON에 넣지 않습니다. iOS 상태는 `.data/ios-state.json`으로 Android 상태와 분리됩니다. 여비 iOS는 현재 설정에 포함되지 않습니다.

`.env.ios`에는 `APP_STORE_CONNECT_KEY_TYPE=team`, 팀 `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER_ID`, `APP_STORE_CONNECT_KEY_PATH`(`.p8`의 절대 경로)를 적습니다. 키 내용은 채팅, 저장소, 로그에 넣지 마세요. 이 팀 키는 관리자 역할이어서 리뷰 조회에 필요한 것보다 권한이 넓습니다. 사용을 줄이려면 나중에 리뷰 조회용 최소 권한 키를 별도로 검토하세요. 현재 개인 키는 기존 자동화 사용 여부를 확인하기 전까지 무효화하지 마세요. 개인 키를 사용할 경우 `APP_STORE_CONNECT_KEY_TYPE=individual`로 설정하고 Issuer ID는 생략합니다. 두 키 종류의 JWT 형식은 다릅니다.

웹훅 URL을 준비했다면 `.env.ios`의 `DISCORD_WEBHOOK_URL_BANDALART_IOS`에 로컬에서 직접 적으세요. 설정과 권한을 확인한 후에만 `pnpm ios:once`로 첫 기준점을 만들고, 그 결과를 확인한 뒤 `pnpm ios:watch`를 별도 프로세스로 운영하세요. 이 저장소의 기존 `pnpm watch`는 Google Play 전용으로 유지됩니다. 첫 iOS 조회는 모든 현재 리뷰를 기준점으로 저장하며 과거 리뷰 알림을 보내지 않습니다. 이후 같은 리뷰 ID의 제목·본문·별점 변화는 다시 알립니다. Apple 응답에는 수정 시각이 없으므로 메시지의 날짜는 작성 시각이고, 변경 판정에는 내용 지문을 사용합니다.

리뷰 API는 작성된 고객 리뷰를 반환합니다. 별점만 남긴 평점의 개별 이벤트는 이 방식으로 감시할 수 없습니다. 네트워크·인증·API·응답 오류가 나면 해당 실행의 상태를 저장하지 않고 실패로 보고합니다. 여러 채널 중 일부 전송만 성공한 경우 재시도 시 중복 알림이 갈 수 있습니다.

Apple 공식 문서: [고객 리뷰 조회](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps-_id_-customerreviews), [개인 키 생성과 관리](https://developer.apple.com/help/app-store-connect/get-started/app-store-connect-api/), [JWT 생성](https://developer.apple.com/documentation/appstoreconnectapi/generating-tokens-for-api-requests).

## License

MIT
