import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { costOf, estimate } from "../lib/pricing.mjs";
import { OFFICIAL } from "../lib/probes/official.mjs";
import { CHECKS, createRunner } from "../lib/runner.mjs";
import { createStore } from "../lib/store.mjs";

const M = 1e6;
/** 每百万 token 的输入、输出、缓存读取、缓存写入各多少美元。 */
const rates = (model) => [{ input: M }, { output: M }, { input: M, cacheRead: M }, { input: M, cacheWrite: M }].map((usage) => Number(costOf(model, usage)?.toFixed(4)));

test("官价：同一档的新老型号各按各的价", () => {
  for (const [want, ...names] of [
    [[4, 20, 0.2, 5], "claude-opus-5-6", "anthropic/claude-opus-5.6", "claude-opus-5-6[1m]", "claude-opus-5-5-20260901"],
    [[5, 25, 0.5, 6.25], "claude-opus-5", "claude-opus-4-8", "claude-opus-4-5-20251101"],
    [[15, 75, 1.5, 18.75], "claude-opus-4-1-20250805", "claude-opus-4-20250514", "claude-4.1-opus", "claude-3-opus-20240229"],
    [[8, 40, 0.2, 10], "claude-fable-5-2", "claude-mythos-5-2"],
    [[10, 50, 0.25, 12.5], "claude-fable-5-1"],
    [[10, 50, 1, 12.5], "claude-fable-5"],
    [[2, 10, 0.1, 2.5], "claude-sonnet-5-6", "claude-sonnet-5-5"],
    [[2, 10, 0.2, 2.5], "claude-sonnet-5"],
    [[3, 15, 0.3, 3.75], "claude-sonnet-4-6", "claude-sonnet-4-5-20250929", "claude-4.5-sonnet", "claude-3-5-sonnet-20241022"],
    [[0.1, 0.5, 0.01, 0.125], "claude-haiku-5-5"],
    [[1, 5, 0.1, 1.25], "claude-haiku-4-5-20251001", "claude-4.5-haiku"],
    [[0.8, 4, 0.08, 1], "claude-3-5-haiku-20241022"],
    [[8, 40, 0.4, 10], "gpt-6.3-astra"],
    [[2, 10, 0.1, 2.5], "openai/gpt-6.2-sol"],
    [[5, 30, 0.5, 6.25], "gpt-5.6-sol", "gpt-5.6-sol-xhigh", "gpt-5.5", "gpt-5.5-xhigh"],
    [[0.15, 0.6, 0.003, 0.1875], "deepseek-v4-flash", "deepseek-v4.1-flash-1214"],
    [[1.5, 4.5, 0.075, 1.875], "qwen4-max"],
    [[2, 6, 0.25, 2.5], "qwen3.8-max"],
  ]) for (const name of names) assert.deepEqual(rates(name), want, name);
});

test("官价：不认识的型号不报价", () => {
  for (const name of ["llama-5", "gpt-5.5-pro", "kimi-k3.1-pro-highspeed", ""]) assert.equal(costOf(name, { input: M }), null, name);
  assert.ok(Object.values(estimate({ model: "llama-5", api: "chat" })).every(({ output, usd }) => output > 0 && usd === null), "用量照样估");
  assert.equal(estimate({ model: "constructor", api: "chat" }).ability.output, 14_000, "和程序自带的名字重了也不出错");
});

test("预估：四项都有，做题的输出量用这个型号的官方实测", () => {
  const total = (rows, name) => Object.values(rows).reduce((sum, row) => sum + row[name], 0);
  for (const [model, { output }] of Object.entries(OFFICIAL)) {
    const rows = estimate({ model, api: "anthropic" });
    assert.deepEqual(Object.keys(rows).sort(), Object.keys(CHECKS).sort());
    assert.equal(rows.ability.output, output.reduce((a, b) => a + b, 0), model);
    assert.ok(total(estimate({ model, api: "anthropic" }, { quick: true }), "usd") < total(rows, "usd"), "快速体检更便宜");
  }
  const usd = total(estimate({ model: "claude-opus-5-6", api: "anthropic" }), "usd");
  assert.ok(usd > 0.5 && usd < 0.8, `Opus 5.6 四项全测大约 0.6 美元，算出来 ${usd}`);
  assert.ok(estimate({ model: "claude-opus-5-6", api: "chat" }).fingerprint.output < estimate({ model: "claude-opus-5-6", api: "anthropic" }).fingerprint.output, "接口不带签名时少发几次");
});

test("官价：以前的记录也按现在的价格折算", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-pricing-"));
  const store = createStore(dataDir);
  const id = "20261227120000000-0a1b2c3d";
  const usage = { input: 1000, output: 10_000, cacheRead: 0, cacheWrite: 0, thinking: 0 };
  store.saveReport({ id, createdAt: "2026-12-27T12:00:00.000Z", state: "done", level: "ok", target: { name: "旧记录", host: "x", model: "claude-opus-5-6", api: "anthropic", via: "direct" }, perf: { avgMs: 5 }, usage: { ...usage, total: 11_000, estUsd: 0.765 }, checks: [{ id: "cache", name: "缓存读取", state: "done", trace: [{ label: "首次发送", at: 0, ms: 5, usage }], result: { level: "ok", summary: "", findings: [] } }] });
  const runner = createRunner({ store, configDir: dataDir, dataDir });
  assert.deepEqual([runner.get(id).usage.estUsd, runner.list()[0].usage.estUsd], [0.204, 0.204]);
});
