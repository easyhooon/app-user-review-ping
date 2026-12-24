import assert from "node:assert/strict";
import test from "node:test";
import { formatDiscordReview, formatMessage, type ReviewMessageEvent } from "../src/review-message.js";

test("Discord webhooks preserve all prior review information, translation, exact store link", () => {
  const event: ReviewMessageEvent = {
    kind: "updated", previous: { starRating: 4 },
    review: {
      packageName: "io.github.teamentry.letterbox", reviewId: "synthetic-review", authorName: "테스트 리뷰어",
      text: "Useful app\n@everyone", starRating: 2, reviewerLanguage: "en", reviewerTerritory: "US",
      appVersionCode: 4, appVersionName: "1.0.0", lastModifiedAt: "2026-12-24T00:00:00Z",
    },
    korean: "유용한 앱",
  };
  const previous = formatMessage(event, { maxLength: 2000 });
  const payload = formatDiscordReview(event);
  const card = payload.embeds[0];
  assert.equal(card.color, 0xe74c3c);
  assert.match(card.title, /LetterBox · Android/);
  assert.equal([card.title, card.footer.text, card.description, `스토어: ${card.url}`].join("\n"), previous);
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
  assert.equal(card.url, "https://play.google.com/store/apps/details?id=io.github.teamentry.letterbox");
  assert.equal(formatDiscordReview({ ...event, review: { ...event.review, starRating: 5 }}).embeds[0].color, 0x2ecc71);
});
