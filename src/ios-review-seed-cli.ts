import { readFile, writeFile } from "node:fs/promises";
import { loadConfig } from "./config.js";
import { seedSql } from "./ios-review-seed.js";

// 사용법: node --import tsx src/ios-review-seed-cli.ts <iOS 설정 파일> <출력 SQL 경로>
// 로컬 launchd를 멈춘 뒤 실행한다. 멈추기 전 스냅샷은 그 뒤 리뷰를 모른다.
const [configPath, outputPath] = process.argv.slice(2);
if (!configPath || !outputPath) throw new Error("사용법: ios-review-seed-cli.ts <ios 설정 파일> <출력 SQL 경로>");
const config = await loadConfig(configPath);
const [app] = config.apps;
if (config.apps.length !== 1 || !app?.appStoreId) throw new Error("앱 하나와 appStoreId가 있는 iOS 설정이어야 합니다.");
const state = JSON.parse(await readFile(config.stateFile, "utf8"));
const { sql, reviews } = seedSql(state, app.packageName, app.appStoreId);
await writeFile(outputPath, sql, { mode: 0o600 });
console.log(`${app.packageName} (${app.appStoreId}) reviews=${reviews} -> ${outputPath}`);
