/** 잠깐만 기다리고 실패해도 원문 알림을 보낸다. */
export const TRANSLATION_TIMEOUT_MS = 2_500;

export function distinctTranslation(original: string, candidate: unknown): string | undefined {
  const plain = (value: string) => value.trim().replace(/\s+/g, " ");
  if (typeof candidate !== "string" || !candidate.trim() ||
      plain(original) === plain(candidate) || !/\p{Script=Hangul}/u.test(candidate)) return;
  return candidate.trim();
}

/** 공개 리뷰여도 연락처·링크·예약번호 등의 원문을 별도 번역 서비스에 보내지 않는다. */
function containsSensitivePattern(text: string): boolean {
  return /https?:\/\/|www\.|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+?\d[\s().-]*){6,}|(?:카드|계좌|결제|주문|예약|인증|password|order|booking|payment|card|bank|otp|code|pin|密码|验证码|注文|認証).{0,16}\d{3,}/i.test(text);
}

/** 타사로 전송하는 내용은 제목과 본문뿐. 제공된 키가 없으면 호출하지 않는다. */
export async function translateAppleReview(
  text: string, key: string | undefined, fetcher: typeof fetch,
): Promise<string | undefined> {
  if (!key?.trim() || !text.trim() || text.length > 5000 || containsSensitivePattern(text)) return;
  // 한글 외 문자가 없는 한국어 문장은 번역·감지 요청 자체를 생략한다.
  if (/\p{Script=Hangul}/u.test(text) && /^[\p{Script=Hangul}\P{L}]+$/u.test(text)) return;
  try {
    const response = await fetcher("https://translation.googleapis.com/language/translate/v2", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key.trim() },
      body: JSON.stringify({ q: text, target: "ko", format: "text" }),
      signal: AbortSignal.timeout(TRANSLATION_TIMEOUT_MS),
      redirect: "manual",
    });
    if (!response.ok) return;
    const body = await response.json() as { data?: { translations?: Array<{ detectedSourceLanguage?: string; translatedText?: unknown }> } };
    const translated = body?.data?.translations?.[0];
    if (!translated?.detectedSourceLanguage || /^ko(?:-|$)/i.test(translated.detectedSourceLanguage)) return;
    return distinctTranslation(text, translated.translatedText);
  } catch {
    // 오류 원문에 키나 리뷰가 있을 수 있으므로 남기지 않는다.
    return;
  }
}
