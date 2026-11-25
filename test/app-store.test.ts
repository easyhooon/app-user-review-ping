import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppStoreClient, individualToken, teamToken } from "../src/app-store.js";
import type { Config } from "../src/config.js";
import type { NotificationEvent } from "../src/notifier.js";
import { pollOnce } from "../src/poller.js";

const first = {
  id: "review-1",
  attributes: {
    title: "제목",
    body: "좋아요",
    rating: 5,
    createdDate: "2026-09-03T00:00:00Z",
    reviewerNickname: "사용자",
    territory: "KOR",
  },
};

test("개인 키 JWT는 sub를 사용하고 issuer 없이 ES256 서명한다", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const token = individualToken("TESTKEY123", privateKey.export({
    format: "pem", type: "pkcs8",
  }).toString(), 1_758_000_000_000);
  const [header, payload, signature] = token.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header!, "base64url").toString()), {
    alg: "ES256", kid: "TESTKEY123", typ: "JWT",
  });
  assert.deepEqual(JSON.parse(Buffer.from(payload!, "base64url").toString()), {
    sub: "user", iat: 1_758_000_000, exp: 1_758_001_200, aud: "appstoreconnect-v1",
  });
  assert.equal(verify("sha256", Buffer.from(`${header}.${payload}`), {
    key: publicKey, dsaEncoding: "ieee-p1363",
  }, Buffer.from(signature!, "base64url")), true);
});

test("팀 키 JWT는 issuer를 사용하고 subject 없이 ES256 서명한다", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const token = teamToken(
    "TESTTEAM123",
    "a127039b-2e63-4b60-921f-7a11d08f301c",
    privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    1_758_000_000_000,
  );
  const [header, payload, signature] = token.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header!, "base64url").toString()), {
    alg: "ES256", kid: "TESTTEAM123", typ: "JWT",
  });
  assert.deepEqual(JSON.parse(Buffer.from(payload!, "base64url").toString()), {
    iss: "a127039b-2e63-4b60-921f-7a11d08f301c",
    iat: 1_758_000_000, exp: 1_758_001_200, aud: "appstoreconnect-v1",
  });
  assert.equal(verify("sha256", Buffer.from(`${header}.${payload}`), {
    key: publicKey, dsaEncoding: "ieee-p1363",
  }, Buffer.from(signature!, "base64url")), true);
});

test("App Store 리뷰의 모든 페이지를 읽고 중복 ID를 한 번만 반환한다", async () => {
  const urls: string[] = [];
  const client = new AppStoreClient(async (url) => {
    urls.push(url);
    return urls.length === 1
      ? { data: [first], links: { next: url + "&page[cursor]=two" } }
      : { data: [first, {
        id: "review-2",
        attributes: {
          body: "괜찮아요", rating: 4, createdDate: "2026-09-04T00:00:00Z",
        },
      }] };
  });
  const reviews = await client.listReviews("6743101965", "반다라트 iOS");
  assert.equal(reviews.length, 2);
  assert.equal(reviews[0]?.store, "app-store");
  assert.equal(reviews[0]?.storeUrl, "https://apps.apple.com/app/id6743101965");
  assert.equal(reviews[0]?.text, "제목\n좋아요");
  assert.equal(reviews[0]?.authorName, "사용자");
  assert.equal(reviews[1]?.authorName, "익명 사용자");
  assert.match(urls[0]!, /\/v1\/apps\/6743101965\/customerReviews/);
  assert.equal(new URL(urls[0]!).searchParams.get("limit"), "200");
  assert.equal(new URL(urls[0]!).searchParams.get("sort"), "-createdDate");
});

test("잘못된 페이지와 리뷰는 상태 기준점으로 처리하지 않는다", async () => {
  const invalidLink = new AppStoreClient(async () => ({
    data: [first], links: { next: "https://example.com/steal" },
  }));
  await assert.rejects(invalidLink.listReviews("6743101965", "반다라트 iOS"), /페이지네이션/);
  const invalidReview = new AppStoreClient(async () => ({
    data: [{ id: "bad", attributes: { body: "text", rating: 7, createdDate: "bad" } }],
  }));
  await assert.rejects(invalidReview.listReviews("6743101965", "반다라트 iOS"), /필수 필드/);
  const failed = new AppStoreClient(async () => { throw new Error("HTTP 429"); });
  await assert.rejects(failed.listReviews("6743101965", "반다라트 iOS"), /HTTP 429/);
});

test("iOS 첫 조회는 기준점이고 본문 수정은 한 번만 알린다", async () => {
  const directory = await mkdtemp(join(tmpdir(), "app-store-review-"));
  const config: Config = {
    pollIntervalSeconds: 900,
    stateFile: join(directory, "ios-state.json"),
    apps: [{ packageName: "반다라트 iOS", appStoreId: "6743101965" }],
  };
  const events: NotificationEvent[] = [];
  let body = "좋아요";
  const client = new AppStoreClient(async () => ({
    data: [{ ...first, attributes: { ...first.attributes, body } }],
  }));
  const resolver = () => [{ send: async (event: NotificationEvent) => { events.push(event); } }];
  try {
    const source = { listReviews: () => client.listReviews("6743101965", "반다라트 iOS") };
    assert.equal((await pollOnce(config, source, resolver)).notifications, 0);
    body = "더 좋아요";
    assert.equal((await pollOnce(config, source, resolver)).notifications, 1);
    assert.equal((await pollOnce(config, source, resolver)).notifications, 0);
    assert.equal(events[0]?.kind, "updated");
    assert.equal(events[0]?.review.lastModifiedAt, "2026-09-03T00:00:00.000Z");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
