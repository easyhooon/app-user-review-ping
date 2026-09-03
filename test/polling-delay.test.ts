import assert from "node:assert/strict";
import test from "node:test";
import { nextPollDelaySeconds } from "../src/polling-delay.js";

test("성공 시 설정한 폴링 주기를 유지한다", () => {
  assert.equal(nextPollDelaySeconds(900, 0), 900);
});

test("연속 실패 시 두 배로 늘리고 1시간에서 제한한다", () => {
  assert.equal(nextPollDelaySeconds(900, 1), 1_800);
  assert.equal(nextPollDelaySeconds(900, 2), 3_600);
  assert.equal(nextPollDelaySeconds(900, 9), 3_600);
});
