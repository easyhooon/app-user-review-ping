import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";

async function withConfig(
  value: unknown,
  run: (path: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "play-user-review-config-"));
  const path = join(directory, "watch.config.json");
  await writeFile(path, JSON.stringify(value));
  try {
    await run(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("기본값과 앱별 웹훅 환경 변수 이름을 읽는다", async () => {
  await withConfig({
    apps: [{
      packageName: "com.example.app",
      slackWebhookEnv: "SLACK_WEBHOOK_APP",
      discordWebhookEnv: "DISCORD_WEBHOOK_APP",
      teamsWebhookEnv: "TEAMS_WEBHOOK_APP",
    }],
  }, async (path) => {
    const config = await loadConfig(path);
    assert.equal(config.pollIntervalSeconds, 900);
    assert.equal(config.stateFile, ".data/state.json");
    assert.equal(config.apps[0]?.teamsWebhookEnv, "TEAMS_WEBHOOK_APP");
  });
});

test("중복 패키지명을 거부한다", async () => {
  await withConfig({
    apps: [
      { packageName: "com.example.app" },
      { packageName: "com.example.app" },
    ],
  }, async (path) => {
    await assert.rejects(loadConfig(path), /packageName은 중복될 수 없습니다/);
  });
});

test("잘못된 폴링 주기와 환경 변수 이름을 거부한다", async () => {
  await withConfig({
    pollIntervalSeconds: 10,
    apps: [{ packageName: "com.example.app" }],
  }, async (path) => {
    await assert.rejects(loadConfig(path), /30 이상의 정수/);
  });

  await withConfig({
    apps: [{
      packageName: "com.example.app",
      slackWebhookEnv: "not-valid-name!",
    }],
  }, async (path) => {
    await assert.rejects(loadConfig(path), /올바른 환경 변수 이름/);
  });
});
