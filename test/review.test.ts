import assert from "node:assert/strict";
import test from "node:test";
import { classifyReview } from "../src/domain/review.js";

test("첫 관측은 기존 리뷰 알림을 만들지 않는다", () => {
  assert.equal(classifyReview(false, null, "2026-09-01T00:00:00.000Z"), null);
});

test("기준점 이후 처음 보는 reviewId는 신규 리뷰다", () => {
  assert.equal(classifyReview(true, null, "2026-09-01T00:00:00.000Z"), "new");
});

test("수정 시각이 바뀐 기존 리뷰는 수정 리뷰다", () => {
  assert.equal(
    classifyReview(
      true,
      "2026-09-01T00:00:00.000Z",
      "2026-09-02T00:00:00.000Z",
    ),
    "updated",
  );
});

test("같은 수정 시각은 중복 알림을 만들지 않는다", () => {
  assert.equal(
    classifyReview(
      true,
      "2026-09-01T00:00:00.000Z",
      "2026-09-01T00:00:00.000Z",
    ),
    null,
  );
});
