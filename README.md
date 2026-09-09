# App User Review Ping

모바일 앱 스토어에 새 사용자 리뷰가 등록되거나 기존 리뷰가 수정되면 Slack, Discord 또는 Teams로 알려주는 작은 알리미입니다.

현재 Google Play provider를 지원합니다. App Store Connect provider는 [Issue #1](https://github.com/easyhooon/app-user-review-ping/issues/1)에서 준비 중입니다.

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

## License

MIT
