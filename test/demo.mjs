// 演示：三个模拟中转站加一份假的用量和账单，不调用任何真实模型，也不碰你的 Magpie。node test/demo.mjs
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QUESTIONS } from "../lib/probes/official.mjs";
import { startService } from "../lib/server.mjs";
import { poolPanel, sites, startMock } from "./mock-relay.mjs";

const between = (low, high) => low + Math.random() * (high - low);
const patience = (system, user) => {
  if (/355/.test(user)) return between(2200, 3400);
  if (/ANSWER: <answer>/.test(user)) return between(400, 1300);
  return system.length > 5000 ? between(500, 1100) : between(500, 1500);
};

// 老实站照公开价打六折；掺水站比公开价还贵，另外公开了号池页面；新站没有账单接口。
const honest = await startMock({ numbers: "seven", site: sites.newApi({ spent: () => used("honest").cost * .6, calls: () => used("honest").calls }) });
const cheat = await startMock({ inject: true, dropSystem: true, rewrite: true, signing: "repeat", refusesAs: "claude-sonnet-5-5", depth: 0.38, wrong: [QUESTIONS[4].q, QUESTIONS[6].q], noCache: true, site: { ...sites.sub2api({ spent: () => used("cheat").cost * 1.35, calls: () => used("cheat").calls }), "GET /api/upstream-status": poolPanel([[46, 58], [31, 66], [52, 71], [18, 49], null, [40, 62], [27, 55], [38, 60]]) } });
const fresh = await startMock({ numbers: "seven", depth: 0.72, noCache: true, rewrite: true });

// 用户自己填地址和密钥的站，没有加进 Magpie。
const mine = await startMock({ site: { ...sites.newApi({ logs: () => Array.from({ length: 18 }, (_, i) => ({ type: 2, quota: 34_000, created_at: Math.floor(Math.max(new Date().setHours(0, 0, 0, 0), Date.now() - i * 300_000) / 1000), prompt_tokens: 900, completion_tokens: 1400, other: JSON.stringify({ claude: true, cache_tokens: 52_000, cache_write_tokens: 1800 }) })) }), "GET /api/usage/token/": () => ({ data: { total_available: 12_300_000 } }) } });

const dir = mkdtempSync(join(tmpdir(), "relay-demo-"));
writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ "relay-usage": { type: "api", key: mine.key, metadata: { baseUrl: mine.url } } }));
const relay = (id, name, mock) => ({ id, name, key: mock.key, chat: `${mock.url}/v1`, anthropic: mock.url, models: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"] });
writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [relay("fresh", "示例新站", fresh), relay("honest", "示例老实站", honest), relay("cheat", "示例掺水站", cheat), { id: "codex", name: "示例订阅账号" }] }));

// 假的 Magpie 网关：到现在为止每小时的用量
const hours = Array.from({ length: 24 }, (_, h) => {
  const busy = h <= new Date().getHours() ? [0, 0, 0, 0, 0, 0, 0, .1, .5, 1.3, 1.7, 1.2, .3, .9, 1.6, 2, 1.4, .8, .4, .7, 1.1, .9, .5, .2][h] : 0;
  const all = busy * 900_000 * between(.8, 1.2);
  return { label: String(h).padStart(2, "0"), calls: Math.round(busy * 22), errors: 0, input: Math.round(all * .14), cache_read: Math.round(all * .8), cache_write: 0, output: Math.round(all * .06), cost: all * 1.7e-6 };
});
const sum = (key) => hours.reduce((total, h) => total + h[key], 0);
const SHARES = { honest: .5, cheat: .26, fresh: .08, codex: .16 };
const used = (id) => ({ provider: id, ...Object.fromEntries(["calls", "input", "cache_read", "output", "cost"].map((k) => [k, k === "cost" ? sum(k) * SHARES[id] : Math.round(sum(k) * SHARES[id])])), errors: 0, cache_write: 0 });
const soon = (h) => new Date(Date.now() + h * 3600_000).toISOString();
const cards = () => [
  { provider: "honest", kind: "balance", balance: "$38.20", windows: [] },
  { provider: "cheat", kind: "subscription", windows: [{ name: "1 day", used: 71 }, { name: "7 days", used: 44, resetsAt: soon(61) }] },
  { provider: "codex", kind: "subscription", plan: "plus", windows: [{ name: "5 hours", used: 93, resetsAt: soon(1.3) }, { name: "7 days", used: 28, resetsAt: soon(118) }] },
];
const gateway = createServer((req, res) => {
  const reply = (body) => res.setHeader("content-type", "application/json").end(JSON.stringify(body));
  if (req.url === "/v1/models") return reply({ data: [] });
  if (req.url.startsWith("/v1/magpie/usage")) return reply({ series: hours, cache_hit_rate: sum("cache_read") / (sum("cache_read") + sum("input")), providers: Object.keys(SHARES).map(used) });
  reply({ data: cards() });
});
await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));

// 假的参考库：按数字的尾数分成两种结果
const loadBank = async () => ({
  builtAt: "演示",
  analyze(outputs) {
    const list = outputs.flatMap((o) => o.text.split(", "));
    const seven = list.filter((n) => n.endsWith("7")).length / list.length > 0.25;
    const names = seven ? [["claude-opus-5.6", .91], ["claude-opus-5.5", .05], ["claude-sonnet-5.6", .02], ["claude-fable-5.2", .01], ["gemini-4-argon", .01]] : [["gpt-4o", .93], ["mimo-v2.5", .04], ["deepseek-v3.2", .01], ["qwen3.8-27b", .01], ["glm-5.2", .01], ["claude-opus-5.6", .002]];
    return { decision: "scored", probability: names[0][1], results: names.map(([name, probability]) => ({ model: name, display_name: name, family_name: "", probability })) };
  },
});

const port = Number(process.env.PORT) || 3520;
const dataDir = join(dir, "data");
const service = await startService({ port, dataDir, configDir: dir, gateway: `http://127.0.0.1:${gateway.address().port}` }, { probeOptions: { loadBank, waitMs: 500 }, client: { auth: { set: async () => {} } }, downloads: dir });

// 先留两条现成的记录，耗时改成接近真实的数字
const call = (path, body) => fetch(`http://127.0.0.1:${port}/api/${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${service.token}` }, body: body && JSON.stringify(body) }).then((r) => r.json());
await call("pools", { provider: "cheat", url: cheat.url });
for (const provider of ["honest", "cheat"]) {
  const { id } = await call("jobs", { target: { provider, model: "claude-opus-5-6", via: "direct" }, checks: ["injection", "fingerprint", "ability", "cache"] });
  while ((await call(`jobs/${id}`)).state === "running") await new Promise((r) => setTimeout(r, 50));
}
const speed = { injection: () => [1800, 4600], fingerprint: (i) => (i < 6 ? [11000, 17000] : [2400, 4800]), ability: (i) => [12000 + i * 1600, 17000 + i * 2400], cache: () => [1900, 4200] };
readdirSync(join(dataDir, "reports")).forEach((file, i) => {
  const path = join(dataDir, "reports", file);
  const job = JSON.parse(readFileSync(path, "utf8"));
  for (const check of job.checks) check.trace.forEach((t, i) => {
    t.ms = Math.round(between(...speed[check.id](i)));
    if (t.ttftMs !== null) Object.assign(t, { ttftMs: Math.round(between(700, 1600)), tps: t.usage?.output > 50 ? Number(between(80, 140).toFixed(1)) : null });
  });
  Object.assign(job, { elapsed: 148_000 + i * 21_000, createdAt: new Date(Date.now() - (i + 1) * 5.3 * 3600_000).toISOString() });
  job.target.via = "agent";
  writeFileSync(path, JSON.stringify(job));
});
for (const mock of [honest, cheat, fresh]) Object.assign(mock.options, { delay: patience, tps: 1500 });
console.log(`演示已启动：http://127.0.0.1:${port}/?provider=fresh`);
