import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createBilling, tryRelay } from "../lib/billing.mjs";
import { relayOrigin } from "../lib/config.mjs";
import { enableCard, menuBarHooks, signIn } from "../lib/menubar.mjs";
import { sites, startMock } from "./mock-relay.mjs";

const open = [];
after(() => Promise.all(open.map((s) => s.close())));
const relayWith = async (site) => {
  const mock = await startMock({ site });
  open.push(mock);
  return mock;
};
const now = Math.floor(Date.now() / 1000);
const claudeLog = { type: 2, quota: 250_000, created_at: now, prompt_tokens: 100, completion_tokens: 50, other: JSON.stringify({ claude: true, cache_tokens: 800, cache_write_tokens: 100 }) };
const openaiLog = { type: 2, quota: 250_000, created_at: now, prompt_tokens: 1000, completion_tokens: 50, other: JSON.stringify({ cache_tokens: 700 }) };
const newApi = (token, logs = [claudeLog, openaiLog]) => ({ ...sites.newApi({ logs: () => logs }), "GET /api/usage/token/": () => ({ code: true, data: { object: "token_usage", ...token } }) });
const read = (mock) => tryRelay(mock.url, mock.key);

/** 用假的 Magpie 配置跑真正的菜单栏钩子。auths 是登录记录，providers 是已经加进 Magpie 的供应商。 */
async function hooksWith({ auths = {}, providers = [], used = [] }) {
  const configDir = mkdtempSync(join(tmpdir(), "relay-fill-"));
  writeFileSync(join(configDir, "providers.json"), JSON.stringify({ providers }));
  const save = (all) => writeFileSync(join(configDir, "plugin-auth.json"), JSON.stringify(all));
  save(auths);
  const gateway = createServer((req, res) => res.end(JSON.stringify(req.url.includes("usage") ? { series: [], providers: used } : { data: [] })));
  await new Promise((r) => gateway.listen(0, "127.0.0.1", r));
  open.push({ close: () => (gateway.closeAllConnections(), new Promise((r) => gateway.close(r))) });
  const options = { gateway: `http://127.0.0.1:${gateway.address().port}`, configDir, dataDir: join(configDir, "data") };
  const { auth, provider, config } = menuBarHooks({ options, settings: () => ({}), billing: createBilling(options) });
  return { auth, provider, config, save, configDir, card: (login) => auth.usage(async () => login) };
}
const deepseek = { id: "ds", name: "DeepSeek", preset: "deepseek", key: "sk-ds-official", chat: "https://api.deepseek.invalid/v1" };

test("地址怎么写都行，不是网址的不收", () => {
  for (const text of ["https://a.example.com", " a.example.com/v1/ ", "https://a.example.com/v1/chat/completions"]) assert.equal(relayOrigin(text), "https://a.example.com");
  assert.equal(relayOrigin("http://127.0.0.1:3000/v1"), "http://127.0.0.1:3000");
  for (const junk of ["", null, "ftp://a.example.com", "a b", "https://"]) assert.equal(relayOrigin(junk), "");
});

test("new-api：余额取密钥额度和账户余额里少的那个，缓存按两种格式算", async () => {
  const bill = await read(await relayWith(newApi({ total_available: 5_000_000, unlimited_quota: false, user_quota: { total_available: 1_000_000 } })));
  assert.deepEqual([bill.cost, bill.calls, bill.balance], [1, 2, 2]);
  assert.deepEqual([bill.input, bill.output, bill.cacheRead], [2000, 100, 1500], "Claude 格式的输入不含缓存，要加上");
  assert.equal((await read(await relayWith(newApi({ total_available: 0, unlimited_quota: true })))).unlimited, true);
  assert.equal((await read(await relayWith(newApi({ total_available: -5, unlimited_quota: false })))).balance, 0);
});

test("关掉日志的 new-api 和只给余额的中转站：至少显示余额", async () => {
  const credit = { "GET /dashboard/billing/subscription": { hard_limit_usd: 73 }, "GET /dashboard/billing/usage": { total_usage: 7 * 7.3 * 100 } };
  const yuan = await relayWith({ "GET /api/status": { data: { quota_per_unit: 500000, quota_display_type: "CNY", usd_exchange_rate: 7.3 } }, ...credit });
  const bill = await read(yuan);
  assert.equal(bill.cost, null);
  assert.ok(Math.abs(bill.balance - 3) < 1e-9, "人民币显示的要折回美元额度");
  const plain = await read(await relayWith({ "GET /dashboard/billing/subscription": { hard_limit_usd: 10 }, "GET /dashboard/billing/usage": { total_usage: 250 } }));
  assert.deepEqual([plain.cost, plain.balance], [null, 7.5]);
});

test("sub2api 和 claude-relay-service：余额、限额和 token", async () => {
  const today = { requests: 3, actual_cost: 0.4, input_tokens: 100, output_tokens: 50, cache_read_tokens: 800, cache_creation_tokens: 100 };
  const resetsAt = new Date(Date.now() + 3600_000).toISOString();
  const sub = await read(await relayWith({ "GET /v1/usage": { remaining: 12.5, usage: { today }, rate_limits: [{ window: "5h", limit: 10, used: 4, reset_at: resetsAt }] } }));
  assert.deepEqual([sub.balance, sub.input, sub.output, sub.cacheRead], [12.5, 1000, 50, 800]);
  assert.deepEqual(sub.windows, [{ name: "5 hours", used: 40, resetsAt }]);
  const plan = await read(await relayWith({ "GET /v1/usage": { remaining: -1, usage: { today }, subscription: { daily_usage_usd: 1, daily_limit_usd: 4, weekly_usage_usd: 1, weekly_limit_usd: null } } }));
  assert.deepEqual([plan.unlimited, plan.balance, plan.windows.map((w) => [w.name, w.used])], [true, undefined, [["1 day", 25]]]);
  const crs = await read(await relayWith({ ...sites.crs({ spent: () => 1.5, total: 40 }), "POST /apiStats/api/user-model-stats": { success: true, data: [{ requests: 2, inputTokens: 10, outputTokens: 5, cacheReadTokens: 80, cacheCreateTokens: 10 }] } }));
  assert.deepEqual([crs.cost, crs.calls, crs.balance, crs.input, crs.output, crs.cacheRead], [1.5, 2, 30, 100, 5, 80]);
});

test("登录：当场核对，填错了说清楚是哪里错", async () => {
  const mock = await relayWith(newApi({ total_available: 500_000 }));
  const host = new URL(mock.url).host;
  assert.deepEqual(await signIn({ baseUrl: `${mock.url}/v1`, apiKey: ` ${mock.key} ` }), { type: "success", key: mock.key, metadata: { email: host, baseUrl: mock.url } });
  const why = async (inputs) => {
    const { type, error } = await signIn(inputs);
    assert.equal(type, "failed");
    assert.ok(!error.includes("sk-"), error);
    return error;
  };
  assert.match(await why({ baseUrl: mock.url, apiKey: "sk-wrong-key" }), /不认这把密钥/);
  assert.match(await why({ baseUrl: "http://127.0.0.1:1", apiKey: "sk-x" }), /连不上，请检查地址/);
  assert.match(await why({ baseUrl: (await relayWith({})).url, apiKey: "sk-x" }), /没有认出这把密钥，或者没有开放/);
  assert.match(await why({ baseUrl: "", apiKey: "sk-x" }), /请填写中转站的网址/);
  assert.match(await why({ baseUrl: mock.url, apiKey: "密钥" }), /非英文字符/);
  assert.ok(mock.visits.every((v) => !v.url.includes("sk-")));
});

test("卡片显示填的那个中转站，不会再选中官方渠道", async () => {
  const mock = await relayWith(newApi({ total_available: 5_000_000 }));
  const login = await signIn({ baseUrl: mock.url, apiKey: mock.key });
  const filled = { type: "api", key: login.key, metadata: login.metadata };
  const placeholder = { type: "api", key: "local-usage-card", metadata: { email: "今日用量" } };
  const used = [{ provider: "ds", calls: 9, input: 1e6, output: 10, cost: 5 }];

  const empty = await hooksWith({ auths: { "relay-usage": placeholder }, providers: [deepseek], used });
  assert.match((await empty.card(placeholder)).error, /还没有中转站/);

  const { card, auth, configDir } = await hooksWith({ auths: { "relay-usage": placeholder, "relay-usage#ab12": filled }, providers: [deepseek], used });
  const shown = await card(filled);
  assert.deepEqual([shown.plan, shown.balance], [login.metadata.email, "$10.00 · $1.00 · Σ2.1K · 缓存75%"]);
  assert.equal((await card(placeholder)).plan, login.metadata.email, "自动也只在中转站里选");
  assert.ok(!readFileSync(join(configDir, "data", "bills.json"), "utf8").includes(mock.key));
  assert.deepEqual([auth.same(filled, placeholder), auth.same(placeholder, filled), auth.same(filled, filled)], [true, undefined, undefined], "只换掉占位的记录");

  let written = 0;
  const client = { auth: { set: async () => void written++ } };
  await enableCard(client, configDir);
  assert.equal(written, 0, "不能盖掉用户填的密钥");
  await enableCard(client, empty.configDir);
  assert.equal(written, 1);
});

test("同一把密钥已经加进 Magpie 时不重复算；读不到时写明原因", async () => {
  const site = newApi({ total_available: 5_000_000 });
  const mock = await relayWith(site);
  const { key, metadata } = await signIn({ baseUrl: mock.url, apiKey: mock.key });
  const filled = { type: "api", key, metadata };
  const both = await hooksWith({ auths: { "relay-usage": filled }, providers: [{ id: "a", name: "我的中转", key, chat: `${mock.url}/v1` }] });
  assert.equal((await both.card(filled)).plan, "我的中转");
  site["GET /api/status"] = { status: 503 };
  const broken = await hooksWith({ auths: { "relay-usage": filled } });
  assert.match((await broken.card(filled)).error, /没有读到 .* 503/);
});

test("填了密钥的账号能取到模型，请求原样转发；占位的账号没有模型，也不报错", async () => {
  const models = [{ id: "claude-opus-5-6", display_name: "Opus" }, { id: "gpt-x", supported_endpoint_types: ["openai"] }, { id: "[官转] Claude-X" }];
  const mock = await relayWith({ ...newApi({ total_available: 5 }), "GET /v1/models": () => ({ data: models }) });
  const { key, metadata } = await signIn({ baseUrl: mock.url, apiKey: mock.key });
  const filled = { type: "api", key, metadata };
  const { provider, config, auth } = await hooksWith({ auths: { "relay-usage": filled }, providers: [deepseek, { id: "a", name: "测试", key: "sk-other", anthropic: "https://a.invalid" }] });
  const settings = {};
  await config(settings);
  assert.equal(settings.provider["relay-usage"].passthrough, true, "只收 Claude Code 的中转站，改过的请求不认");
  const list = await provider.models({}, { auth: filled });
  assert.deepEqual(Object.values(list).map((m) => [m.id, m.api.npm, m.api.url]), [["claude-opus-5-6", "@ai-sdk/anthropic", `${mock.url}/v1`], ["gpt-x", "@ai-sdk/openai-compatible", `${mock.url}/v1`], ["[官转] Claude-X", "@ai-sdk/anthropic", `${mock.url}/v1`]]);
  assert.deepEqual(await auth.loader(async () => filled), { apiKey: key, baseURL: `${mock.url}/v1` });

  const placeholder = { type: "api", key: "local-usage-card", metadata: { email: "今日用量" } };
  const none = await provider.models({}, { auth: placeholder });
  assert.deepEqual([Object.keys(none), Object.getOwnPropertySymbols(none)], [[], []], "带上说明的话，Magpie 会当成失败弹出来");
  assert.deepEqual(await auth.loader(async () => placeholder), {});
  await assert.rejects(provider.models({}, { auth: { ...filled, key: "sk-wrong-key" } }), (error) => /没有取到 .* 401/.test(error.message) && !error.message.includes("sk-"));
});

test("加进 Magpie 的中转站：费用和 token 用同一本账；经插件转发的不重复算", async () => {
  const mock = await relayWith(newApi({ total_available: 5_000_000 }));
  const filled = { type: "api", key: "local-usage-card", metadata: { email: "今日用量" } };
  const { card } = await hooksWith({ auths: { "relay-usage": filled }, providers: [{ id: "a", name: "测试", key: mock.key, anthropic: mock.url }], used: [{ provider: "relay-usage", calls: 5, input: 9e6, output: 1, cost: 50 }] });
  assert.equal((await card(filled)).balance, "$10.00 · $1.00 · Σ2.1K · 缓存75%");
});
