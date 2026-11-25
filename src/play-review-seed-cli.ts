import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { loadConfig } from "./config.js";
import { playSeedSql } from "./play-review-seed.js";

// 사용법: node --import tsx src/play-review-seed-cli.ts <Play 설정 파일> <출력 SQL 경로>
// 로컬 launchd를 멈춘 뒤 실행한다. 멈추기 전 스냅샷은 그 뒤 리뷰를 모른다.
const [configPath, outputPath] = process.argv.slice(2);
if (!configPath || !outputPath) throw new Error("사용법: play-review-seed-cli.ts <Play 설정 파일> <출력 SQL 경로>");
const config = await loadConfig(configPath);
const [app] = config.apps;
if (config.apps.length !== 1 || !app || app.appStoreId) throw new Error("Play 앱 하나만 있는 설정이어야 합니다.");
// 로컬 폴러는 저장소 루트(설정 파일 위치)에서 돌므로 상대 경로는 설정 파일 기준으로 푼다.
const statePath = resolve(dirname(resolve(configPath)), config.stateFile);
const state = JSON.parse(await readFile(statePath, "utf8"));
const { sql, reviews } = playSeedSql(state, app.packageName);
await writeFile(outputPath, sql, { mode: 0o600 });
console.log(`${app.packageName} reviews=${reviews} -> ${outputPath}`);
