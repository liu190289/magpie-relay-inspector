import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { toCard } from "../lib/menubar.mjs";
import { startService } from "../lib/server.mjs";
import { poolPanel, startMock } from "./mock-relay.mjs";

let mock, gateway, service, dir, saved = [];
const loadBank = async () => ({ builtAt: "测试", analyze: () => ({ decision: "scored", probability: 0.9, results: [{ model: "claude-opus-5-6", display_name: "claude-opus-5-6", family_name: "", probability: 0.9 }] }) });

before(async () => {
  mock = await startMock("honest");
  dir = mkdtempSync(join(tmpdir(), "relay-inspector-"));
  writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [
    { id: "relay", name: "测试中转", key: mock.key, chat: `${mock.url}/v1`, anthropic: mock.url, models: ["claude-opus-5-6"] },
    { id: "official", name: "官方", preset: "deepseek", key: "sk-official-secret", chat: "https://official.invalid/v1", models: [] },
    { id: "sub", name: "订阅" },
  ] }));
  gateway = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "relay/claude-opus-5-6" }, { id: "relay/vendor/x" }, { id: "bare" }] }));
    if (req.url.startsWith("/v1/magpie/usage")) return res.end(JSON.stringify({ cache_hit_rate: 0.8, series: [{ label: "08", calls: 4, input: 1000, output: 500, cache_read: 4000, cost: 0.25 }], providers: [{ id: "relay", provider: "relay", calls: 4, input: 1000, output: 500, cache_read: 4000, cache_write: 0, cost: 0.25, cache_hit_rate: 0.8 }] }));
    res.end(JSON.stringify({ data: [{ provider: "relay", kind: "balance", balance: "$12.50", windows: [] }, { provider: "sub", kind: "subscription", windows: [{ name: "5 hours", used: 38.2 }] }, { provider: "official", windows: [], error: "HTTP 500" }] }));
  });
  await new Promise((r) => gateway.listen(0, "127.0.0.1", r));
  service = await startService({ port: 0, dataDir: join(dir, "data"), configDir: dir, gateway: `http://127.0.0.1:${gateway.address().port}` }, { probeOptions: { waitMs: 0, retryMs: 5, loadBank }, downloads: dir, client: { auth: { set: async (entry) => void saved.push(entry) } } });
});
after(async () => {
  await service.close();
  await mock.close();
  gateway.closeAllConnections();
  gateway.close();
});

const call = async (path, { method = "GET", body, headers = {} } = {}) => {
  const response = await fetch(`http://127.0.0.1:${service.port}/${path}`, { method, headers: { authorization: `Bearer ${service.token}`, ...headers }, body: body && JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, json: response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
};
const finish = async (id) => {
  for (;;) {
    const { json } = await call(`api/jobs/${id}`);
    if (json.state !== "running") return json;
    await new Promise((r) => setTimeout(r, 20));
  }
};

test("页面和接口都不泄露密钥", async () => {
  const { json, text } = await call("api/state");
  assert.deepEqual(json.providers.map((p) => [p.id, p.relay]), [["relay", true], ["official", false]]);
  assert.ok(!text.includes("sk-"));
});

test("拒绝没有令牌、外部来源和伪造的 Host", async () => {
  assert.equal((await call("api/state", { headers: { authorization: "" } })).status, 401);
  assert.equal((await call("api/state", { headers: { origin: "https://evil.test" } })).status, 403);
  assert.equal((await call("api/state", { headers: { origin: "null" } })).headers.get("access-control-allow-origin"), "null");
  const page = await call("?uiOrigin=https://ok.test/%3Bscript-src%20*");
  assert.ok(page.headers.get("content-security-policy").includes("https://ok.test;"));
  assert.equal(page.headers.get("access-control-allow-origin"), null);
  const status = await new Promise((resolve) => request({ port: service.port, host: "127.0.0.1", path: "/", headers: { host: "evil.test" } }, (r) => resolve(r.statusCode)).end());
  assert.equal(status, 421);
});

test("完整流程：检测、保存、导出、设基准、删除", async () => {
  const started = await call("api/jobs", { method: "POST", body: { target: { provider: "relay", model: "claude-opus-5-6", via: "direct" }, checks: ["injection", "fingerprint", "cache", "ability"] } });
  assert.equal(started.status, 200, started.text);
  const job = await finish(started.json.id);
  assert.equal(job.target.api, "anthropic");
  assert.deepEqual(job.checks.map((c) => c.result.level), ["ok", "ok", "ok", "ok"]);
  assert.equal(job.level, "ok");
  assert.equal(job.requests, 7 + 16 + 7 + 5);
  const trace = job.checks.flatMap((c) => c.trace);
  assert.equal(trace.length, 35, "每次请求都有一条记录");
  assert.deepEqual(job.checks.map((c) => c.total), job.checks.map((c) => c.trace.length));
  assert.ok(trace.every((t) => t.label && t.level && t.note && t.ms >= 0), JSON.stringify(trace.filter((t) => !t.level || !t.note)));
  const planned = (await call("api/state")).json.checks.flatMap((c) => c.labels);
  assert.deepEqual(trace.map((t) => t.label), planned, "记录和预告的顺序一致");
  assert.deepEqual((await call("api/jobs")).json[0].checks.map((c) => c.bars.length), [7, 16, 7, 5]);
  const { path } = (await call(`api/jobs/${job.id}/export`, { method: "POST" })).json;
  assert.match(readFileSync(path, "utf8"), /# 中转站检测报告：正常/);
  const saved = (await call(`api/jobs/${job.id}/baseline`, { method: "POST" })).json["claude-opus-5-6@direct"];
  assert.deepEqual([saved.total, saved.output.length, saved.thought.length], [7, 7, 7]);
  const files = readdirSync(join(dir, "data"), { recursive: true }).map((f) => join(dir, "data", f)).filter((f) => statSync(f).isFile());
  for (const file of files) {
    assert.ok(!readFileSync(file, "utf8").includes(mock.key), file);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o077, 0, file);
  }
  await call(`api/jobs/${job.id}`, { method: "DELETE" });
  assert.equal((await call(`api/jobs/${job.id}`)).status, 404);
});

test("同一家中转站测两次，签名重复会被发现", async () => {
  const again = async () => finish((await call("api/jobs", { method: "POST", body: { target: { provider: "relay", model: "claude-opus-5-6", via: "direct" }, checks: ["fingerprint"] } })).json.id);
  mock.flags.signing = "rotate";
  try {
    assert.equal((await again()).checks[0].result.level, "ok");
    assert.match((await again()).checks[0].result.summary, /在以前的检测里出现过/);
  } finally {
    delete mock.flags.signing;
  }
});

test("中转站限制同时请求数时，改成一个一个发", async () => {
  const slow = await startMock({ parallel: 1 }, { delay: 40 });
  try {
    const target = { manual: { baseUrl: slow.url, key: slow.key, api: "anthropic" }, model: "claude-opus-5-6", via: "direct" };
    const job = await finish((await call("api/jobs", { method: "POST", body: { target, checks: ["fingerprint", "ability"] } })).json.id);
    assert.deepEqual(job.checks.map((c) => [c.result.level, c.trace.length]), [["ok", 16], ["ok", 7]], JSON.stringify(job.checks.map((c) => c.result.summary)));
  } finally {
    await slow.close();
  }
});

test("不是 Claude 时只采集数字样本，预告的次数也跟着少", async () => {
  const started = (await call("api/jobs", { method: "POST", body: { target: { provider: "relay", model: "gpt-6", via: "direct" }, checks: ["fingerprint"] } })).json;
  assert.equal(started.checks[0].total, 3);
  assert.equal((await finish(started.id)).checks[0].trace.length, 3);
  assert.equal((await call("api/state")).json.checks.find((c) => c.id === "fingerprint").basic, 3);
});

test("404 时分得清是地址还是模型名：别的请求成功过，就不再怀疑地址", async () => {
  const picky = await startMock({ only: ["claude-opus-5-6"], turnAway: { status: 404, message: "Not Found" } });
  try {
    const run = async (model) => (await finish((await call("api/jobs", { method: "POST", body: { target: { manual: { baseUrl: picky.url, key: picky.key, api: "anthropic" }, model, via: "direct" }, checks: ["fingerprint"] } })).json.id)).checks[0];
    const swapped = (await run("claude-opus-5-6")).trace.filter((t) => t.diagnosis);
    assert.deepEqual(swapped.map((t) => [t.label, t.diagnosis.title]), [["换个型号，去掉思考", "中转站不支持当前模型名（404）"], ["换个型号，带上思考", "中转站不支持当前模型名（404）"]]);
    assert.equal((await run("claude-opus-5-5")).result.diagnosis.title, "地址或模型名对不上（404）");
  } finally {
    await picky.close();
  }
});

test("前面成功过就不怪地址，哪怕中转站从不上报用量", async () => {
  let asked = 0;
  const flaky = createServer((req, res) => {
    req.resume();
    if (++asked > 3) return res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Just a moment...</title>");
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }));
  });
  await new Promise((r) => flaky.listen(0, "127.0.0.1", r));
  try {
    const job = (await call("api/jobs", { method: "POST", body: { target: { manual: { baseUrl: `http://127.0.0.1:${flaky.address().port}`, key: "sk-x", api: "chat" }, model: "gpt-6", via: "direct" }, checks: ["injection"] } })).json;
    const { trace } = (await finish(job.id)).checks[0];
    assert.ok(trace.some((t) => /返回的是一个网页/.test(t.note)));
    assert.deepEqual(trace.filter((t) => t.diagnosis), []);
    assert.ok(trace.every((t) => !("answered" in t)), "记录里不留多余的字段");
  } finally {
    flaky.closeAllConnections();
    flaky.close();
  }
});

test("检测前的预估：按选中的型号和接口给，完整和快速各一份", async () => {
  const { json } = await call("api/estimate?model=claude-opus-5-6&api=anthropic");
  assert.deepEqual(Object.keys(json), ["full", "quick"]);
  assert.ok(json.full.ability.output > 14_000 && json.full.ability.usd > 0.2 && json.full.ability.usd < 0.5);
  assert.equal((await call("api/estimate?model=llama-5&api=chat")).json.full.cache.usd, null);
  assert.equal((await call("api/estimate")).status, 200, "还没选模型");
});

test("临时填写：密钥错误时停止后面的检测", async () => {
  const body = { target: { model: "m", manual: { baseUrl: mock.url, key: "sk-bad", api: "chat" } }, checks: ["injection", "cache"] };
  const job = await finish((await call("api/jobs", { method: "POST", body })).json.id);
  assert.deepEqual(job.checks.map((c) => c.state), ["failed", "skipped"]);
  assert.equal(job.level, "unknown");
  assert.ok(!JSON.stringify(job).includes("sk-bad"));
});

test("路径穿越和无效输入", async () => {
  assert.equal((await call("api/jobs/..%2F..%2Fproviders")).status, 404);
  assert.equal((await call("api/jobs", { method: "POST", body: { target: { provider: "nope", model: "m" }, checks: ["cache"] } })).status, 400);
  assert.equal((await call("api/jobs", { method: "POST", body: { target: {}, checks: ["constructor"] } })).status, 400);
});

test("今日用量：额度、费用、token、缓存命中", async () => {
  const { json } = await call("api/usage");
  const relay = json.rows[0];
  assert.deepEqual([relay.id, relay.balance, relay.tokens, relay.cost, relay.hitRate], ["relay", "$12.50", 5500, 0.25, 0.8]);
  assert.deepEqual(json.rows.find((r) => r.id === "sub").limits[0].windows, [{ name: "5 hours", used: 38.2, resetsAt: null }]);
  assert.equal(json.rows.find((r) => r.id === "official").balanceError, "HTTP 500");
  assert.equal(json.rows.find((r) => r.id === "official").hitRate, null);
  assert.deepEqual([json.totals.tokens, json.totals.input], [5500, 5000]);
  assert.deepEqual([json.hours[0].label, json.hours[0].tokens, json.hours[0].cacheRead], ["08", 5500, 4000]);
  assert.deepEqual((await call("api/models")).json, { relay: ["claude-opus-5-6", "vendor/x"] });
});

test("号池页面：保存前先读一遍，读不懂的不保存", async () => {
  const save = (body) => call("api/pools", { method: "POST", body });
  assert.equal((await save({ provider: "relay", url: "ftp://x" })).status, 400);
  assert.equal((await save({ provider: "nope", url: mock.url })).status, 400);
  assert.match((await save({ provider: "relay", url: mock.url })).json.error, /没有提供能读的额度数据/);
  mock.flags.site = { "GET /api/upstream-status": poolPanel([[20, 30], [40, 50]]) };
  assert.deepEqual((await save({ provider: "relay", url: mock.url })).json, { relay: mock.url });
  const { json } = await call("api/usage?refresh=1");
  assert.deepEqual(json.rows[0].pool.windows.map((w) => w.used), [30, 40]);
  assert.deepEqual((await save({ provider: "relay", url: "" })).json, {});
  assert.deepEqual((await call("api/state")).json.pools, {});
});

test("菜单栏：保存来源并登记卡片", async () => {
  assert.equal((await call("api/menubar", { method: "POST", body: { source: "relay" } })).status, 200);
  assert.deepEqual([saved[0].path.id, saved[0].body.type], ["relay-usage", "api"]);
  assert.equal((await call("api/state")).json.menuBar.source, "relay");
  assert.equal((await call("api/menubar", { method: "POST", body: {} })).status, 400);
});

test("菜单栏：卡片文字按行拆开，每行不超过 10 个字", async () => {
  const { json } = await call("api/usage");
  assert.equal(toCard(json, "").balance, "$12.50 · ≈$0.250 · Σ5.5K · 缓存80%", "这家没有账单接口，费用是估的");
  assert.equal(toCard(json, "").plan, "测试中转");
  assert.equal(toCard(json, "total").balance, "≈$0.250 · Σ5.5K · 缓存80%");
  assert.equal(toCard(json, "sub").balance, "余62% · $0.00 · Σ0 · 缓存—");
  assert.equal(toCard(json, "已删除的供应商").plan, "测试中转");
  json.rows[0].brief = "额度: $1234567.89 · x";
  for (const part of toCard(json, "relay").balance.split(" · ")) assert.ok(part.length <= 10, part);
  assert.equal(toCard(json, "relay").balance.split(" · ").length, 4);
});

test("快速体检、TTFT/TPS、真实消耗汇总与双站对比导出", async () => {
  const startA = await call("api/jobs", { method: "POST", body: { target: { provider: "relay", model: "claude-opus-5-6", via: "direct" }, checks: ["injection", "fingerprint", "cache"], mode: "quick" } });
  assert.equal(startA.status, 200, startA.text);
  const jobA = await finish(startA.json.id);
  assert.equal(jobA.mode, "quick");
  assert.equal(jobA.level, "ok");
  assert.equal(jobA.requests, 7 + 10 + 4, "快速模式缩减签名和缓存轮次");
  assert.ok(jobA.perf.avgMs >= 0 && jobA.perf.samples === 21);
  assert.ok(jobA.perf.avgTtftMs !== null && jobA.perf.avgTtftMs >= 0, "流式请求应记录首字延迟 TTFT");
  assert.equal(jobA.perf.avgTps, null, "回答不是只有一两个词，就是一下子全到，都不算速度");
  assert.ok(jobA.usage && jobA.usage.input > 0 && jobA.usage.output > 0 && jobA.usage.estUsd >= 0);

  const startB = await call("api/jobs", { method: "POST", body: { target: { provider: "relay", model: "llama-5", via: "direct" }, checks: ["injection", "cache"], mode: "quick" } });
  const jobB = await finish(startB.json.id);
  assert.ok(jobB.usage.total > 0 && jobB.usage.estUsd === null, "不认识的型号没有官价");
  assert.match(readFileSync((await call(`api/jobs/${jobB.id}/export`, { method: "POST" })).json.path, "utf8"), /按官价估算 —/);

  assert.equal((await call("api/compare", { method: "POST", body: { ids: [jobA.id, jobA.id] } })).status, 400);
  const cmp = await call("api/compare", { method: "POST", body: { ids: [jobA.id, jobB.id] } });
  assert.equal(cmp.status, 200, cmp.text);
  assert.match(cmp.json.markdown, /# 中转站横向对比：/);
  assert.match(cmp.json.markdown, /平均首字延迟 \(TTFT\)/);
  assert.match(cmp.json.markdown, /\| 本次消耗 \(估算官价\) \| [\d,]+ tok \(约 \$[\d.]+\) \| [\d,]+ tok \(—\) \|/, "不能把不认识的型号写成 $0");
  assert.match(readFileSync(cmp.json.path, "utf8"), /claude-opus-5-6/);
});

test("币种切换接口：支持将中转站切换为人民币并同步菜单栏", async () => {
  assert.equal((await call("api/currencies", { method: "POST", body: { provider: "relay", currency: "EUR" } })).status, 400);
  assert.deepEqual((await call("api/currencies", { method: "POST", body: { provider: "relay", currency: "CNY" } })).json, { relay: "CNY" });
  const { json } = await call("api/usage");
  assert.equal(json.rows[0].currency, "CNY");
  assert.equal(json.rows[0].balance, "¥12.50");
  assert.equal(json.cards.relay.balance, "¥12.50 · ≈¥0.250 · Σ5.5K · 缓存80%");
  assert.deepEqual((await call("api/currencies", { method: "POST", body: { provider: "relay", currency: "" } })).json, {});
});
