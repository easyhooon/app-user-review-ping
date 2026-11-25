import assert from "node:assert/strict";
import test from "node:test";
import { runTargets, type SchedulerEnv } from "../src/review-scheduler.js";

function binding(calls: string[], status = 200, body = "ok") {
  return {
    async fetch(input: string, init?: RequestInit) {
      calls.push(`${init?.method} ${new URL(input).pathname}`);
      return new Response(body, { status });
    },
  };
}

const quiet = async <T>(run: () => Promise<T>) => {
  const { log, error } = console;
  console.log = () => {}; console.error = () => {};
  try { return await run(); } finally { Object.assign(console, { log, error }); }
};

test("모든 대상을 POST로 호출한다", async () => {
  const ios: string[] = [];
  const play: string[] = [];
  const env: SchedulerEnv = {
    TARGETS: JSON.stringify([
      { binding: "YEOBEE_IOS", path: "/poll" },
      { binding: "PLAY", path: "/com.yeobee" },
      { binding: "PLAY", path: "/com.nexters.bandalart" },
    ]),
    YEOBEE_IOS: binding(ios),
    PLAY: binding(play),
  };
  await quiet(() => runTargets(env));
  assert.deepEqual(ios, ["POST /poll"]);
  assert.deepEqual(play.sort(), ["POST /com.nexters.bandalart", "POST /com.yeobee"]);
});

test("한 대상이 실패해도 나머지를 호출하고, 끝에 실패를 모아 던진다", async () => {
  const ok: string[] = [];
  const env: SchedulerEnv = {
    TARGETS: JSON.stringify([
      { binding: "BROKEN", path: "/poll" },
      { binding: "MISSING", path: "/poll" },
      { binding: "OK", path: "/poll" },
    ]),
    BROKEN: binding([], 500, "Exceeded CPU"),
    OK: binding(ok),
  };
  await assert.rejects(quiet(() => runTargets(env)), /2건 실패: BROKEN\/poll, MISSING\/poll/);
  assert.deepEqual(ok, ["POST /poll"]);
});

test("TARGETS 형식이 틀리면 아무것도 호출하지 않는다", async () => {
  await assert.rejects(runTargets({ TARGETS: "[]" }), /하나 이상/);
  await assert.rejects(runTargets({ TARGETS: JSON.stringify([{ binding: "x", path: "/a" }]) }), /형식/);
});
