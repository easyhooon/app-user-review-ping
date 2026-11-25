// 리뷰 알림 Worker들을 Cron 하나로 깨우는 스케줄러. 무료 플랜 Cron Trigger는 계정당 5개라,
// iOS 리뷰 Worker 2개와 Play 리뷰 Worker(앱 2개)는 자기 Cron 없이 이 Worker가 Service Binding으로 호출한다.
// 호출받는 Worker는 호출마다 따로 실행되어 CPU 10ms·D1 쿼리 50개 한도를 따로 받는다.
// 이 Worker는 상태를 갖지 않는다. 같은 알림 중복 방지는 호출받는 Worker의 lease·SENDING 기록이 맡는다.

interface ServiceBinding {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

export interface SchedulerEnv {
  /** 호출 대상 JSON. 예: [{"binding":"PLAY","path":"/com.yeobee"}] */
  TARGETS: string;
  [binding: string]: unknown;
}

interface Target {
  binding: string;
  path: string;
}

export function parseTargets(env: SchedulerEnv): Target[] {
  let raw: unknown;
  try {
    raw = JSON.parse(env.TARGETS ?? "");
  } catch {
    throw new Error("TARGETS가 JSON이 아닙니다.");
  }
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("TARGETS에 대상이 하나 이상 필요합니다.");
  return raw.map((value, index) => {
    const item = (value ?? {}) as Record<string, unknown>;
    if (typeof item.binding !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(item.binding) ||
        typeof item.path !== "string" || !item.path.startsWith("/")) {
      throw new Error(`TARGETS[${index}] 형식이 올바르지 않습니다.`);
    }
    return { binding: item.binding, path: item.path };
  });
}

/** 모든 대상을 동시에 호출한다. 한 대상의 실패가 다른 대상을 막지 않고, 끝에 실패를 모아 던진다. */
export async function runTargets(env: SchedulerEnv): Promise<void> {
  const targets = parseTargets(env);
  const results = await Promise.allSettled(targets.map(async (target) => {
    const service = env[target.binding] as ServiceBinding | undefined;
    if (!service || typeof service.fetch !== "function") throw new Error("Service Binding이 없습니다.");
    // 호스트 이름은 바인딩 호출에서 쓰이지 않는다. 경로와 메서드만 의미가 있다.
    const response = await service.fetch(`https://internal${target.path}`, { method: "POST" });
    if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
  }));
  const failures: string[] = [];
  for (const [index, result] of results.entries()) {
    const target = targets[index]!;
    const name = `${target.binding}${target.path}`;
    if (result.status === "fulfilled") {
      console.log(`${name} ok`);
    } else {
      const message = result.reason instanceof Error ? result.reason.message : "unknown";
      console.error(`${name} 실패: ${message}`);
      failures.push(name);
    }
  }
  if (failures.length > 0) throw new Error(`리뷰 Worker 호출 ${failures.length}건 실패: ${failures.join(", ")}`);
}

type WaitUntil = { waitUntil(promise: Promise<unknown>): void };

export default {
  async scheduled(_controller: unknown, env: SchedulerEnv, ctx: WaitUntil) {
    ctx.waitUntil(runTargets(env));
  },
};
