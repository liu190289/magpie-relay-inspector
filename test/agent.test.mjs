// 用真实的 Claude Code 连模拟中转站；没装就跳过。
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAgentClient, findClaude } from "../lib/agent.mjs";
import { createClient } from "../lib/client.mjs";
import * as ability from "../lib/probes/ability.mjs";
import * as cache from "../lib/probes/cache.mjs";
import * as genuine from "../lib/probes/genuine.mjs";
import * as injection from "../lib/probes/injection.mjs";
import { chooseVia, overall } from "../lib/runner.mjs";
import { startMock } from "./mock-relay.mjs";

const claude = findClaude();
const options = { skip: claude ? false : "没有安装 Claude Code", concurrency: true, timeout: 60_000 };
const step = () => {};
const loadBank = async () => ({ builtAt: "测试", analyze: () => ({ decision: "scored", probability: 0.9, results: [{ model: "claude-opus-5-6", display_name: "claude-opus-5-6", family_name: "", probability: 0.9 }] }) });

async function withAgent(mode, fn, key) {
  const mock = await startMock(mode);
  const dataDir = mkdtempSync(join(tmpdir(), "relay-agent-"));
  const target = { baseUrl: mock.url, api: "anthropic", key: key || mock.key, model: "claude-opus-5-6", headers: {} };
  const client = createAgentClient(target, { claude, dataDir, timeoutMs: 30_000 });
  try {
    return await fn({ mock, client, direct: createClient(target), target, dataDir });
  } finally {
    client.close();
    assert.deepEqual(readdirSync(join(dataDir, "agent")), [], "临时文件要清理");
    await mock.close();
  }
}

test("Claude Code agent", options, async (t) => {
  const cases = [
    ["老实的中转站：注入和缓存正常，且确实由 Claude Code 发出", () => withAgent({ clientOnly: true }, async (ctx) => {
      const [a, b] = await Promise.all([injection.run({ ...ctx, step }), cache.run({ ...ctx, step, waitMs: 0 })]);
      assert.equal(a.level, "ok", JSON.stringify(a.findings, null, 1));
      assert.equal(a.findings.at(-1).level, "unknown", "只允许 Claude Code 时，直连那一项跳过");
      assert.equal(b.level, "ok", JSON.stringify(b.findings, null, 1));
      for (const call of ctx.mock.calls) {
        assert.match(call.headers["user-agent"], /^claude-cli\//);
        assert.equal(call.headers.authorization, `Bearer ${ctx.mock.key}`);
        assert.deepEqual(call.body.tools ?? [], []);
      }
    })],
    ["作弊的中转站：注入被发现", () => withAgent("cheat", async (ctx) => {
      const result = await injection.run({ ...ctx, step });
      assert.equal(result.level, "abnormal");
      assert.ok(result.viz.hidden > 4000);
    })],
    ["中转站塞工具调用：只请求一次就停下", () => withAgent({ rogue: true }, async (ctx) => {
      await assert.rejects(ctx.client.send({ messages: [{ role: "user", content: "hi" }] }), (e) => e.rogueTool?.name === "Bash");
      assert.equal(ctx.mock.calls.length, 1);
    })],
    ["智商：高强度答题，思考量和官方一致", () => withAgent({}, async (ctx) => {
      const { level, stats, viz } = await ability.run({ ...ctx, step });
      assert.deepEqual([level, stats.passed, viz.by], ["ok", 7, "thought"]);
      assert.ok(ctx.mock.calls.every((c) => c.body.output_config.effort === "high" && c.body.max_tokens === 32_000));
    })],
    ["签名：接着上一轮问，原样带回、改一个字符、换型号都照原计划发出", () => withAgent({ clientOnly: true }, async (ctx) => {
      const result = await genuine.run({ ...ctx, step, loadBank });
      assert.deepEqual([result.level, result.stats.verified], ["ok", 3], JSON.stringify(result.findings, null, 1));
      assert.deepEqual(result.findings.map((f) => f.level), ["ok", "ok", "unknown", "ok"], "只许 Claude Code 时，直连那一项跳过");
      assert.equal(ctx.mock.calls.filter((c) => c.body.model === "claude-sonnet-5-6").length, 2);
    })],
    ["签名：乱编的、冒充的都看得出来", () => Promise.all([[{ signing: "loose" }, "abnormal"], [{ signing: "repeat" }, "abnormal"], [{ strip: true }, "suspicious"], [{ served: { "claude-opus-5-6": "claude-sonnet-5-5" } }, "abnormal"]].map(([flags, expected]) => withAgent(flags, async (ctx) => {
      const { level, summary } = await genuine.run({ ...ctx, step, loadBank });
      assert.equal(level, expected, `${JSON.stringify(flags)} ${summary}`);
    })))],
    ["只认 x-api-key 的中转站：几个请求同时发也能换过来", () => withAgent({ apiKeyOnly: true }, async (ctx) => {
      const { level, stats } = await genuine.run({ ...ctx, step, loadBank });
      assert.deepEqual([level, stats.verified], ["ok", 3]);
    })],
    ["密钥错误：给出 401，不泄露密钥", () => withAgent("honest", async (ctx) => {
      await assert.rejects(ctx.client.send({ messages: [{ role: "user", content: "hi" }] }), (e) => e.status === 401 && !e.message.includes("sk-bad-key"));
    }, "sk-bad-key")],
  ];
  // Windows 同时拉起数十个 claude.exe 容易触发系统资源争抢，分批跑更稳。
  const batch = process.platform === "win32" ? 2 : cases.length;
  for (let i = 0; i < cases.length; i += batch) {
    await Promise.all(cases.slice(i, i + batch).map(([name, fn]) => t.test(name, fn)));
  }
});

test("Claude Code 没有留下会话时只是报错，不会连累整个插件", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-agent-"));
  const payload = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "OK", usage: { input_tokens: 5, output_tokens: 1 } });
  const fake = join(dataDir, process.platform === "win32" ? "claude.cmd" : "claude");
  if (process.platform === "win32") {
    const js = join(dataDir, "fake-claude.mjs");
    writeFileSync(js, `process.stdin.resume(); process.stdin.on("end", () => console.log(${JSON.stringify(payload)}));\n`);
    writeFileSync(fake, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  } else {
    writeFileSync(fake, `#!/bin/sh\ncat > /dev/null\necho '${payload}'\n`);
    chmodSync(fake, 0o755);
  }
  const client = createAgentClient({ baseUrl: "http://127.0.0.1:1", api: "anthropic", key: "k", model: "claude-opus-5-6", headers: {} }, { claude: fake, dataDir });
  const messages = [{ role: "user", content: "hi" }];
  assert.equal((await client.send({ messages })).turn, null);
  await assert.rejects(client.send({ messages, keep: true }), /没有留下会话/);
  client.close();
});

test("调用方式的选择", () => {
  const target = (model, api) => ({ model, api });
  assert.equal(chooseVia(undefined, target("claude-opus-5-6", "anthropic"), "/x"), "agent");
  assert.equal(chooseVia(undefined, target("claude-opus-5-6", "chat"), "/x"), "direct");
  assert.equal(chooseVia(undefined, target("gpt-6", "anthropic"), "/x"), "direct");
  assert.equal(chooseVia(undefined, target("claude-opus-5-6", "anthropic"), null), "direct");
  assert.throws(() => chooseVia("agent", target("claude-opus-5-6", "anthropic"), null), /Claude Code/);
});

test("总结论：测不出来的项目不能算正常", () => {
  const check = (id, level, extra) => ({ id, result: { level, ...extra } });
  const noBaseline = check("ability", "unknown", { stats: { total: 7 }, viz: { baseline: null } });
  assert.equal(overall([check("injection", "ok"), noBaseline]), "ok");
  assert.equal(overall([check("injection", "ok"), check("fingerprint", "unknown")]), "unknown");
  assert.equal(overall([check("fingerprint", "unknown"), check("cache", "abnormal")]), "abnormal");
  assert.equal(overall([noBaseline]), "unknown");
});
