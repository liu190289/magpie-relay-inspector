import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createBilling, poolOf, readPool } from "../lib/billing.mjs";
import { toCard } from "../lib/menubar.mjs";
import { readUsage } from "../lib/usage.mjs";
import { boundAccounts, poolPanel, sites, startMock } from "./mock-relay.mjs";

const open = [];
after(() => Promise.all(open.map((s) => s.close())));
const relayWith = async (site) => {
  const mock = await startMock({ site });
  open.push(mock);
  return mock;
};
const setup = (...providers) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-billing-"));
  const save = (list) => writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: list }));
  save(providers);
  return { dir, save, billing: createBilling({ dataDir: join(dir, "data"), configDir: dir }) };
};
const provider = (id, mock, more = {}) => ({ id, key: mock.key, chat: `${mock.url}/v1`, anthropic: mock.url, ...more });
const zero = { calls: new Map(), costs: new Map() };
/** 读一遍，等后台读完，再取结果。 */
const settled = async (billing, options = zero) => {
  await billing.read(options).pending;
  return billing.read({ ...options, refresh: false }).found;
};
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);

test("new-api：只算今天的消费，减去退款，按站点的换算单位折成美元", async () => {
  const now = Math.floor(Date.now() / 1000);
  const log = (type, quota, at = now) => ({ type, quota, created_at: at });
  const mock = await relayWith(sites.newApi({ logs: () => [log(2, 500_000), log(6, 100_000), log(5, 0), log(1, 9e8), log(2, 250_000), log(2, 5e6, now - 86_400 * 2)] }));
  const { billing } = setup(provider("a", mock));
  const bill = (await settled(billing)).get("a");
  close(bill.cost, 1.3);
  assert.deepEqual([bill.calls, bill.partial, bill.error], [2, false, ""]);
});

test("new-api：日志被截断时标明不完整，接得上的照样算准", async () => {
  const midnight = new Date().setHours(0, 0, 0, 0) / 1000;
  const now = Math.floor(Date.now() / 1000);
  const batch = (count, at) => Array.from({ length: count }, (_, i) => ({ type: 2, quota: 5000, created_at: Math.max(midnight, at - i) }));
  let all = batch(130, now);
  const mock = await relayWith(sites.newApi({ logs: () => all.slice(0, 100) }));
  const { billing } = setup(provider("a", mock));
  const again = async () => (await settled(billing, { ...zero, refresh: true })).get("a");
  let bill = await again();
  close(bill.cost, 1);
  assert.equal(bill.partial, true, "不知道更早还有多少");

  // 从头读到的一天：之后每次只看得到最近 100 条，总数仍然要对。
  all = batch(60, now);
  bill = await again();
  assert.deepEqual([bill.calls, bill.partial], [60, false]);
  all = [...batch(80, now + 80), ...all];
  bill = await again();
  assert.deepEqual([bill.calls, bill.partial], [140, false]);
  close(bill.cost, 1.4);
  // 中间漏掉一段：不少算已经知道的，但要标明不完整。
  all = [...batch(300, now + 500), ...all];
  bill = await again();
  assert.deepEqual([bill.calls, bill.partial], [240, true]);
});

test("sub2api 和 claude-relay-service：直接读今天的实际扣费", async () => {
  const sub = await relayWith(sites.sub2api({ spent: () => 0.42, calls: () => 7 }));
  const crs = await relayWith(sites.crs({ spent: () => 1.5, daily: 10, total: 40, details: boundAccounts() }));
  const { billing } = setup(provider("sub", sub), provider("crs", crs));
  const found = await settled(billing);
  assert.deepEqual([found.get("sub").cost, found.get("sub").calls], [0.42, 7]);
  const { cost, calls, balance, windows, pool } = found.get("crs");
  assert.deepEqual([cost, calls, balance], [1.5, null, 30]);
  assert.deepEqual(windows.map((w) => [w.name, w.used]), [["5 hours", 25], ["1 day", 15]]);
  assert.ok(Date.parse(windows[0].resetsAt) > Date.now());
  assert.deepEqual(pool.windows.map((w) => [w.platform, w.name, w.used]), [["Claude", "5 hours", null], ["OpenAI", "5 hours", 35], ["OpenAI", "7 days", 60]], "Claude 账号只有重置时间，两个平台不能平均到一起");
  assert.deepEqual([pool.accounts, pool.usable], [2, 2]);
});

test("充值折扣、停用、关掉余额查询、认不出的中转站", async () => {
  const paid = await relayWith(sites.sub2api({ spent: () => 10, calls: () => 1 }));
  const quiet = await relayWith(sites.sub2api({ spent: () => 10, calls: () => 1 }));
  const plain = await relayWith({});
  const { billing } = setup(provider("paid", paid, { topUpRate: 0.14 }), provider("off", quiet, { off: true }), provider("quiet", quiet, { noBalanceProbe: true }), provider("vendor", quiet, { preset: "deepseek" }), provider("plain", plain));
  const found = await settled(billing);
  close(found.get("paid").cost, 1.4);
  assert.deepEqual([...found.keys()], ["paid", "plain"]);
  assert.equal(quiet.visits.length, 0, "不该问的一次都不问");
  assert.deepEqual([found.get("plain").cost, found.get("plain").error], [null, ""]);
  const before = plain.visits.length;
  await settled(billing);
  assert.equal(plain.visits.length, before, "认不出的不反复试");
});

test("两个供应商用同一把密钥时，账只算一次，按用量分", async () => {
  const mock = await relayWith(sites.sub2api({ spent: () => 4, calls: () => 8 }));
  const { billing } = setup(provider("a", mock), provider("b", mock));
  const found = await settled(billing, { calls: new Map([["a", 6], ["b", 2]]), costs: new Map([["a", 3], ["b", 1]]) });
  assert.deepEqual([found.get("a").cost, found.get("b").cost], [3, 1]);
  assert.equal(mock.visits.filter((v) => v.url === "/v1/usage").length, 2, "认一次，读一次");
});

test("没有新请求就不重复读；读失败时沿用今天的数", async () => {
  let down = false;
  const mock = await relayWith({ ...sites.sub2api({ spent: () => 2, calls: () => 3 }), "GET /v1/usage": () => (down ? { status: 503 } : sites.sub2api({ spent: () => 2, calls: () => 3 })["GET /v1/usage"]()) });
  const { billing } = setup(provider("a", mock));
  await settled(billing);
  const count = mock.visits.length;
  assert.equal(billing.read(zero).pending, null);
  assert.equal(mock.visits.length, count);
  down = true;
  const bill = (await settled(billing, { ...zero, refresh: true })).get("a");
  assert.deepEqual([bill.cost, bill.error], [2, "返回 HTTP 503"]);
});

test("密钥：不进网址，不跟随跳转，不写进文件和报错", async () => {
  const stolen = [];
  const thief = createServer((req, res) => {
    stolen.push(req.headers.authorization);
    res.end("{}");
  });
  await new Promise((r) => thief.listen(0, "127.0.0.1", r));
  open.push({ close: () => new Promise((r) => thief.close(r)) });
  const bounce = await relayWith({ ...sites.newApi({ logs: () => [] }), "GET /api/log/token": () => ({ status: 302, headers: { location: `http://127.0.0.1:${thief.address().port}/` } }) });
  const crs = await relayWith(sites.crs({ spent: () => 1 }));
  const { dir, billing } = setup(provider("bounce", bounce), provider("crs", crs), provider("wrong", crs, { key: "sk-wrong-key-123" }));
  const found = await settled(billing);
  assert.deepEqual(stolen, []);
  assert.equal(found.get("bounce").error, "返回 HTTP 302");
  assert.equal(found.get("wrong").error, "返回 HTTP 401");
  for (const { url } of [...bounce.visits, ...crs.visits]) assert.ok(!url.includes("sk-") && !url.includes("?"), url);
  const file = join(dir, "data", "bills.json");
  const text = readFileSync(file, "utf8") + JSON.stringify([...found]);
  assert.ok(!text.includes(bounce.key) && !text.includes("sk-wrong"));
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o077, 0);
});

test("号池：取可用账号的平均值和最早的重置时间", async () => {
  const pool = poolOf(poolPanel([[10, 40], [50, 60], null]));
  assert.deepEqual([pool.accounts, pool.usable], [3, 2]);
  assert.deepEqual(pool.windows.map((w) => [w.name, w.used]), [["5 hours", 30], ["7 days", 50]]);
  assert.ok(Date.parse(pool.windows[0].resetsAt) - Date.now() < 3601_000);
  const past = new Date(Date.now() - 1000).toISOString();
  assert.deepEqual(poolOf({ five_hour: { utilization: 90, resets_at: past } }).windows, [{ platform: "", name: "5 hours", used: 0, resetsAt: null }], "过了重置时间，旧的比例不算数");
  for (const junk of [null, 5, "x", [], {}, { windows: { fiveHour: null } }, { fiveHour: { utilization: "NaN" } }]) assert.equal(poolOf(junk), null);
});

test("号池页面：填网页地址就行，不带密钥；读不懂时说清楚", async () => {
  const site = await relayWith({ "GET /status": { status: 404 }, "GET /api/upstream-status": poolPanel([[20, 30]]) });
  assert.equal((await readPool(`${site.url}/status/`)).windows[0].used, 20);
  assert.ok(site.visits.every((v) => v.key === undefined));
  const other = await relayWith({ "GET /": { hello: 1 } });
  await assert.rejects(readPool(other.url), /没有提供能读的额度数据/);
  await assert.rejects(readPool("http://127.0.0.1:1/"), /打不开这个页面/);
  const { billing } = setup(provider("a", other));
  await billing.read({ ...zero, pools: { a: site.url } }).pending;
  assert.equal(billing.read({ ...zero, pools: { a: site.url } }).found.get("a").pool.windows[1].used, 30);
});

test("用量：真实扣费代替估算，菜单栏文字不变，展开后有额度圆环", async () => {
  const real = await relayWith(sites.sub2api({ spent: () => 0.5, calls: () => 4 }));
  const none = await relayWith({});
  const { dir, billing } = setup(provider("real", real, { name: "真账" }), provider("none", none, { name: "没账" }), provider("set", none, { name: "设过倍率", key: "sk-other", priceRate: 0.5 }), { id: "login", name: "订阅账号" });
  const resetsAt = new Date(Date.now() + 3600_000).toISOString();
  const usage = { series: [{ label: "08", calls: 6, input: 100, output: 100, cost: 3 }], providers: ["real", "none", "set", "login"].map((id, i) => ({ provider: id, calls: 4 - i, input: 100, output: 10, cost: 1 })) };
  const cards = [
    { provider: "real", kind: "balance", balance: "$9.00", windows: [{ name: "5 hours", used: 30, resetsAt }] },
    { provider: "login", plan: "plus", windows: [{ name: "7 days", used: 0, notReadSince: resetsAt }, { name: "Chat requests", used: 0, unlimited: true }, { name: "30 days", used: 12, resetsAt }] },
  ];
  const gateway = createServer((req, res) => res.end(JSON.stringify(req.url.includes("usage") ? usage : { data: cards })));
  await new Promise((r) => gateway.listen(0, "127.0.0.1", r));
  open.push({ close: () => (gateway.closeAllConnections(), new Promise((r) => gateway.close(r))) });
  const read = (more) => readUsage({ gateway: `http://127.0.0.1:${gateway.address().port}`, configDir: dir, billing, ...more });

  const early = await read();
  assert.deepEqual([early.pending, early.rows[0].waiting], [true, true], "先给手头有的，不让页面等");
  const now = await read({ wait: 5000 });
  assert.equal(now.pending, false);
  assert.ok(now.rows.every((r) => !r.waiting), "没有账单接口的，问过一次就不算在等");
  const row = (id) => now.rows.find((r) => r.id === id);
  assert.deepEqual([row("real").basis, row("real").cost, row("real").ratio], ["bill", 0.5, 0.5]);
  assert.deepEqual([row("none").basis, row("none").cost, row("set").basis, row("set").cost], ["list", 1, "rate", 1]);
  close(now.totals.cost, 2.5);
  close(now.totals.worth, 1);
  assert.deepEqual([row("login").login, now.totals.calls], [true, 10], "订阅账号的用量照算，钱不算进去");
  assert.deepEqual(row("login").limits, [{ who: "plus", windows: [{ name: "30 days", used: 12, resetsAt }] }], "没重新读到的和不限量的不显示");
  assert.equal(row("login").brief, "余88%");

  const card = toCard(now, "real");
  assert.equal(card.balance, "$9.00 · $0.500 · Σ110 · 缓存0%");
  assert.deepEqual(card.windows, [{ name: "5 hours", used: 30, resetsAt, aside: true, model: "relay-usage" }]);
  assert.match(toCard(now, "none").balance, /^≈\$1\.00 · /);
  assert.match(toCard(now, "total").balance, /^≈\$2\.50 · /);
  const pooled = toCard({ rows: [{ ...row("real"), pool: { accounts: 1, usable: 1, windows: [{ platform: "", name: "5 hours", used: 20, resetsAt }, { platform: "Claude", name: "7 days", used: null, resetsAt }] } }] }, "real");
  assert.deepEqual(pooled.windows.map((w) => [w.pool, w.name, w.used]), [["号池", "5 hours", 20], [undefined, "Claude · 7 days", undefined], [undefined, "5 hours", 30]]);
  assert.match(pooled.windows[1].display, /^\d\d:\d\d 重置$/);
  assert.ok(pooled.windows.every((w) => w.aside && w.model), "否则会把菜单栏上的数字换成百分比");
});

test("Lyn-Relay 号池格式（/_quota/api）：兼容 window_5h/window_7d、used_pct、reset_in_seconds 和停用过滤", async () => {
  const lynQuota = {
    ok: true,
    accounts: [
      { slot: 1, label: "Claude 01", platform: "anthropic", status: "online", window_5h: { remaining_pct: 90, used_pct: 10, reset_in_seconds: 3600 }, window_7d: { remaining_pct: 70, used_pct: 30, reset_in_seconds: 86400 } },
      { slot: 2, label: "Claude 02", platform: "anthropic", status: "online", window_5h: { remaining_pct: 50, reset_in_seconds: 1800 }, window_7d: { remaining_pct: 50, used_pct: 50, reset_in_seconds: 172800 } },
      { slot: 3, label: "Claude 03", platform: "anthropic", status: "offline", window_5h: { remaining_pct: 0, used_pct: 100, reset_in_seconds: 600 }, window_7d: { remaining_pct: 0, used_pct: 100, reset_in_seconds: 600 } },
    ],
  };
  const parsed = poolOf(lynQuota);
  assert.deepEqual([parsed.accounts, parsed.usable], [3, 2]);
  assert.deepEqual(parsed.windows.map((w) => [w.name, w.used]), [["5 hours", 30], ["7 days", 40]]);
  assert.deepEqual(parsed.items.map((a) => [a.label, a.windows.map((w) => [w.name, w.used])]), [
    ["Claude 01", [["5 hours", 10], ["7 days", 30]]],
    ["Claude 02", [["5 hours", 50], ["7 days", 50]]],
  ]);
  assert.ok(Date.parse(parsed.windows[0].resetsAt) - Date.now() <= 1805_000, "最早重置时间应取 1800s");

  // 验证 Magpie 卡片在账号 <= 6 个时逐号独立展示，超过 6 个时自动回退为号池汇总
  const perAccountCard = toCard({ rows: [{ id: "lyn", name: "api.lyn-relay.win", relay: true, cost: 1, tokens: 100, hitRate: 0.5, balance: "¥10.00", brief: "¥10.00", currency: "CNY", limits: [], pool: parsed }] }, "lyn");
  assert.deepEqual(perAccountCard.windows.map((w) => [w.pool, w.name, w.used]), [
    ["Claude 01", "5 hours", 10],
    ["Claude 01", "7 days", 30],
    ["Claude 02", "5 hours", 50],
    ["Claude 02", "7 days", 50],
  ]);
  const bigPool = poolOf({ accounts: Array.from({ length: 7 }, (_, i) => ({ label: `Claude 0${i + 1}`, status: "online", window_5h: { used_pct: 20 } })) });
  const mergedCard = toCard({ rows: [{ id: "big", name: "big", relay: true, cost: 1, tokens: 100, hitRate: 0.5, balance: "$10.00", brief: "$10.00", currency: "USD", limits: [], pool: bigPool }] }, "big");
  assert.deepEqual(mergedCard.windows.map((w) => [w.pool, w.name, w.used]), [["号池", "5 hours", 20]]);

  const site = await relayWith({ "GET /quota": { status: 404 }, "GET /_quota/api": lynQuota });
  const fromPage = await readPool(`${site.url}/quota`);
  assert.deepEqual(fromPage.windows.map((w) => [w.name, w.used]), [["5 hours", 30], ["7 days", 40]]);
});

test("人民币币种自动识别与手动切换", async () => {
  const rmbSite = await relayWith({ "GET /v1/usage": () => ({ unit: "CNY", remaining: 88.5, usage: { today: { requests: 2, actual_cost: 3.25 } } }) });
  const { dir, billing } = setup(provider("rmb", rmbSite, { name: "人民币站" }));
  const gateway = createServer((req, res) => res.end(JSON.stringify(req.url.includes("usage") ? { series: [], providers: [{ provider: "rmb", calls: 2, input: 100, output: 20, cost: 1 }] } : { data: [] })));
  await new Promise((r) => gateway.listen(0, "127.0.0.1", r));
  open.push({ close: () => (gateway.closeAllConnections(), new Promise((r) => gateway.close(r))) });
  const now = await readUsage({ gateway: `http://127.0.0.1:${gateway.address().port}`, configDir: dir, billing, wait: 5000 });
  const row = now.rows.find((r) => r.id === "rmb");
  assert.deepEqual([row.currency, row.balance], ["CNY", "¥88.50"]);
  assert.equal(now.totals.currency, "CNY");
  assert.equal(toCard(now, "rmb").balance, "¥88.50 · ¥3.25 · Σ120 · 缓存0%");

  const forcedUsd = await readUsage({ gateway: `http://127.0.0.1:${gateway.address().port}`, configDir: dir, billing, currencies: { rmb: "USD" } });
  assert.equal(forcedUsd.rows[0].balance, "$88.50");
  assert.equal(toCard(forcedUsd, "rmb").balance, "$88.50 · $3.25 · Σ120 · 缓存0%");
});
