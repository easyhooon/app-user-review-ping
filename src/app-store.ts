import { sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ApplePage, ApplePageRequester } from "./app-store-reviews.js";

export { AppStoreClient, type ApplePageRequester } from "./app-store-reviews.js";

export function individualToken(keyId: string, privateKey: string, now = Date.now()): string {
  return signedToken(keyId, privateKey, { sub: "user" }, now);
}

export function teamToken(
  keyId: string,
  issuerId: string,
  privateKey: string,
  now = Date.now(),
): string {
  if (!/^[0-9a-fA-F-]{36}$/.test(issuerId)) {
    throw new Error("Apple 팀 Issuer ID가 올바르지 않습니다.");
  }
  return signedToken(keyId, privateKey, { iss: issuerId }, now);
}

function signedToken(
  keyId: string,
  privateKey: string,
  subject: { sub: "user" } | { iss: string },
  now: number,
): string {
  if (!/^[A-Za-z0-9]+$/.test(keyId)) throw new Error("Apple 키 ID가 올바르지 않습니다.");
  const header = base64url({ alg: "ES256", kid: keyId, typ: "JWT" });
  const iat = Math.floor(now / 1000);
  const payload = base64url({
    ...subject, iat, exp: iat + 1200, aud: "appstoreconnect-v1",
  });
  const input = `${header}.${payload}`;
  const signature = sign("sha256", Buffer.from(input), {
    key: privateKey, dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `${input}.${signature}`;
}

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export async function createAppleRequester(
  credentials:
    | { type: "individual"; keyId: string; keyPath: string }
    | { type: "team"; keyId: string; issuerId: string; keyPath: string },
  fetcher: typeof fetch = fetch,
): Promise<ApplePageRequester> {
  if (!credentials.keyPath) throw new Error("Apple 키 파일 경로가 필요합니다.");
  const privateKey = await readFile(credentials.keyPath, "utf8");
  return async (url) => {
    const token = credentials.type === "team"
      ? teamToken(credentials.keyId, credentials.issuerId, privateKey)
      : individualToken(credentials.keyId, privateKey);
    const response = await fetcher(url, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
    });
    if (!response.ok) {
      throw new Error(`App Store Connect 리뷰 조회 실패: HTTP ${response.status}`);
    }
    return await response.json() as ApplePage;
  };
}
