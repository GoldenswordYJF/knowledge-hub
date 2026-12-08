// 证明 BullMQ 的 jobId 去重会把「同名再派发」静默丢掉：这是补抽尾组脏行烧穿 attempts 却不跑作业的机制。
// A 段用临时队列，不碰 kh-topics；B 段只读校验线上 kh-topics 的作业记录。
import { createRequire } from "node:module";

// bullmq/ioredis 只装在 apps/api 下，tools/ 里要按该包的解析上下文取。
const req = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { Queue } = req("bullmq");
const IORedisMod = req("ioredis");
const IORedis = IORedisMod.default ?? IORedisMod;

const url = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const SPACE = "01a1fd42-0644-729c-8214-0c413e4ceea7";
const PAGE = "01a2167d-ca9f-72d0-a09d-a0f7d0b3de0f";
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`PASS ${name}${extra ? " " + extra : ""}`); }
  else { fail++; console.log(`FAIL ${name}${extra ? " " + extra : ""}`); }
};

const mk = () => new IORedis(url, { maxRetriesPerRequest: null });

// A) 临时队列：同 jobId 连加两次 —— 第二次不建作业，也不覆盖数据，派发等于丢失。
const probeName = "kh-probe-jobid";
const connA = mk();
const qa = new Queue(probeName, { connection: connA });
const id = `${SPACE}-2-${PAGE}`;
const payload = (marker: number) => ({ spaceId: SPACE, pageIds: [PAGE], batch: 2, attempt: 2, marker });
const first = await qa.add("extract", payload(1), { jobId: id });
const second = await qa.add("extract", payload(2), { jobId: id });
ok("A1 首次 add 建作业", !!first?.id);
ok("A2 二次 add 回吐同名旧作业（未建新作业）", !!second && second.id === first.id, `id2=${second?.id}`);
const kept = JSON.parse((await connA.hget(`bull:${probeName}:${id}`, "data")) ?? "{}");
ok("A3 旧作业数据未被新派发覆盖", kept?.marker === 1, `marker=${kept?.marker}`);
const counts = await qa.getJobCounts("waiting", "active");
ok("A4 队列里只有 1 个作业", counts.waiting === 1 && counts.active === 0, `waiting=${counts.waiting} active=${counts.active}`);
await qa.obliterate({ force: true });
await qa.close();
await connA.quit();

// B) 线上 kh-topics 的修复证据：派发键带 13 位时间后缀（topic.producer.ts:17），同名再派发不会再被吞。
//    旧口径读 completed/failed 残留，但作业已按 removeOnComplete=100 滚动、补抽结束后两集合归零，故改为直接查作业键。
const connB = mk();
const jobKeys = await connB.keys("bull:kh-topics:*");
const forPage = jobKeys.map((k) => k.replace(/^bull:kh-topics:/, "")).filter((id) => id.startsWith(`${SPACE}-`) && id.includes(PAGE));
const suffixed = forPage.filter((id) => /-\d{13}$/.test(id));
ok(`B 该页派发键已带唯一后缀（共 ${forPage.length} 条，后缀 ${suffixed.length} 条）`, suffixed.length >= 1,
  `样例=${suffixed[0] ?? forPage[0] ?? "无"}`);
console.log(`INFO  kh-topics 作业键 ${jobKeys.length} 条，其中 ${jobKeys.filter((k) => !/-\d{13}$/.test(k)).length} 条是修复前的裸同名键（不被断言，Redis 清理后会归零）`);
await connB.quit();

console.log(`TOPIC_JOBID_PROBE pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
