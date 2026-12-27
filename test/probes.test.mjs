import assert from "node:assert/strict";
import { test } from "node:test";
import { assembleStream, createClient, endpoint, normalizeUsage, parseReply } from "../lib/client.mjs";
import { STRANGER, canonical, isLegacy, nice, refusalIn, refusalOf } from "../lib/models.mjs";
import * as ability from "../lib/probes/ability.mjs";
import * as cache from "../lib/probes/cache.mjs";
import * as fingerprint from "../lib/probes/fingerprint.mjs";
import * as genuine from "../lib/probes/genuine.mjs";
import * as injection from "../lib/probes/injection.mjs";
import { OFFICIAL, QUESTIONS } from "../lib/probes/official.mjs";
import { READERS, refuseOff, startMock } from "./mock-relay.mjs";

const step = () => {};
async function withMock(mode, api, fn, model = "claude-opus-5-6") {
  const mock = await startMock(mode);
  const target = { baseUrl: mock.url, api, key: mock.key, model, headers: {} };
  try {
    return await fn({ mock, target, client: createClient(target, { retryMs: 5 }) });
  } finally {
    await mock.close();
  }
}
const level = (result, title) => result.findings.find((f) => f.title === title)?.level;

test("接口地址拼接", () => {
  assert.equal(endpoint("https://a.co", "chat"), "https://a.co/v1/chat/completions");
  assert.equal(endpoint("https://a.co/v1/", "responses"), "https://a.co/v1/responses");
  assert.equal(endpoint("https://a.co/anthropic", "anthropic"), "https://a.co/anthropic/v1/messages");
  assert.equal(endpoint("https://a.co/v1/chat/completions", "chat"), "https://a.co/v1/chat/completions");
});

test("用量口径：没上报的字段是 null，不是 0", () => {
  assert.deepEqual(normalizeUsage("anthropic", { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 3 }), { input: 100, output: 3, cacheRead: 90, cacheWrite: null, thinking: null });
  assert.equal(normalizeUsage("anthropic", { input_tokens: 1, output_tokens: 9, output_tokens_details: { thinking_tokens: 5 } }).thinking, 5);
  assert.equal(normalizeUsage("chat", { prompt_tokens: 1, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 4 } }).thinking, 4);
  assert.equal(normalizeUsage("chat", { prompt_tokens: 50, completion_tokens: 1 }).cacheRead, null);
  assert.equal(normalizeUsage("chat", undefined), null);
});

for (const api of ["anthropic", "chat"]) {
  test(`注入：老实的中转站全部正常（${api}）`, () => withMock("honest", api, async (ctx) => {
    const result = await injection.run({ ...ctx, step });
    assert.equal(result.level, "ok", JSON.stringify(result, null, 1));
    assert.equal(ctx.mock.calls.length, injection.requests);
    assert.ok(ctx.mock.calls.every((c) => !c.body.tool_choice), "新型号不许强制调用工具");
  }));
  test(`注入：作弊的中转站逐项被发现（${api}）`, () => withMock("cheat", api, async (ctx) => {
    const result = await injection.run({ ...ctx, step });
    assert.equal(result.level, "abnormal");
    assert.equal(result.findings.find((f) => f.title === "隐藏输入").evidence.固定开销, 4218);
    for (const title of ["套取隐藏提示词", "系统提示词送达", "回复内容完整", "工具调用完整"]) assert.equal(level(result, title), "suspicious", title);
  }));
  test(`缓存：正常、失效、造假（${api}）`, async () => {
    const run = (mode) => withMock(mode, api, (ctx) => cache.run({ ...ctx, step, waitMs: 0 }));
    assert.equal((await run("honest")).level, "ok");
    assert.equal((await run({ noCache: true })).level, api === "anthropic" ? "abnormal" : "suspicious");
    const fake = await run({ fakeCache: true });
    assert.equal(fake.level, "abnormal");
    assert.equal(level(fake, "全新内容不应命中"), "abnormal");
  });
}

test("缓存前缀超过所有模型的最低长度", () => {
  assert.ok(cache.buildPrefix().split(/\s+/).length > 5000);
  assert.notEqual(cache.buildPrefix(), cache.buildPrefix());
});

test("只支持流式的中转站也能检测", () => withMock({ streamOnly: true }, "chat", async (ctx) => {
  assert.equal((await injection.run({ ...ctx, step })).level, "ok");
}));

test("报错里的密钥会被隐藏", () => withMock("honest", "chat", async ({ target }) => {
  const client = createClient({ ...target, key: "sk-wrong-secret" });
  await assert.rejects(client.send({ messages: [{ role: "user", content: "hi" }] }), (e) => e.status === 401 && !e.message.includes("sk-wrong-secret"));
}));

test("智商：思考量和官方比", async () => {
  const run = (flags, model, api = "anthropic") => withMock(flags, api, (ctx) => ability.run({ ...ctx, step }), model);
  for (const model of Object.keys(OFFICIAL)) assert.equal((await run({}, model)).level, "ok", model);
  const [good, less, half, haiku, idle, wrong] = await Promise.all([{}, { depth: 0.72 }, { depth: 0.4 }, { served: { "claude-opus-5-6": "claude-haiku-5-5" } }, { depth: 0 }, { dumb: true }].map((flags) => run(flags)));
  assert.deepEqual([good.stats.passed, good.stats.total, good.viz.by, good.viz.baseline.official], [7, 7, "thought", true]);
  assert.ok(Math.abs(good.stats.share - 100) < 5);
  assert.equal(less.level, "suspicious", "思考强度调低");
  assert.equal(half.level, "abnormal");
  assert.equal(haiku.level, "suspicious", "小模型冒充，思考量反而大得多");
  assert.match(idle.summary, /有 7 题完全没有思考/);
  assert.equal(wrong.level, "abnormal", "思考量正常，但全都答错");
  assert.equal((await run({}, "claude-haiku-5-5")).viz.by, "output", "Haiku 的官方数据没有思考量，改比输出");
  const [answers] = await withMock({}, "anthropic", async (ctx) => (await ability.run({ ...ctx, step }), ctx.mock.calls.map((c) => c.body)));
  assert.deepEqual([answers.output_config, answers.thinking, answers.stream], [{ effort: "high" }, { type: "adaptive" }, true]);
});

test("智商：没有内置数据的型号，用自己设的基准比", async () => {
  const run = (flags, baseline, api = "anthropic", model = "claude-opus-4-8") => withMock(flags, api, (ctx) => ability.run({ ...ctx, step, baseline }), model);
  const first = await run({});
  assert.equal(first.level, "unknown", "没有基准不能下结论");
  assert.equal(first.viz.baseline, null);
  const baseline = { ...first.stats, source: "我的官方渠道" };
  assert.equal((await run({}, baseline)).level, "ok");
  assert.equal((await run({ depth: 0.4 }, baseline)).level, "abnormal");
  assert.equal((await run({}, { passed: 16, total: 16, seed: 1 })).level, "unknown", "旧版的基准不能用");
  assert.match((await run({}, undefined, "chat", "claude-opus-5-6")).summary, /只能和 Anthropic 接口比/);
});

test("智商：题目的答案可独立验证", () => {
  const [product, dates] = QUESTIONS;
  const [a, b] = product.q.match(/\d+/g).map(BigInt);
  assert.equal(product.a, String(a * b));
  const day = new Date(dates.q.match(/\d{4}-\d{2}-\d{2}/)[0]);
  for (let i = 0; i < 16; i++) day.setUTCDate(day.getUTCDate() + 3 * day.getUTCDate() + day.getUTCMonth() + 1);
  assert.equal(dates.a, day.toISOString().slice(0, 10));
  const [base, exponent, mod] = QUESTIONS.at(-1).q.match(/\d+/g).map(BigInt);
  let value = 1n;
  for (let i = 0n; i < exponent; i++) value = (value * base) % mod;
  assert.equal(QUESTIONS.at(-1).a, String(value));
  for (const [model, { output, thought }] of Object.entries(OFFICIAL)) assert.ok(output.length === QUESTIONS.length && (thought ?? output).length === QUESTIONS.length, model);
});

const bankOf = (name, probability = 0.9) => async () => ({ builtAt: "测试", analyze: () => ({ decision: "scored", probability, results: [{ model: name, display_name: name, family_name: "", probability }, { model: "other", display_name: "other", family_name: "", probability: 1 - probability }] }) });
const inspect = (flags, { api = "anthropic", model = "claude-opus-5-6", loadBank = bankOf(model) } = {}) => withMock(flags, api, async (ctx) => ({ ...(await genuine.run({ ...ctx, step, loadBank })), calls: ctx.mock.calls }), model);

test("真伪：官方签名每次不同，原样能用，改一个字符就被拒收", async () => {
  const result = await inspect({});
  assert.equal(result.level, "ok", JSON.stringify(result, null, 1));
  assert.deepEqual([result.stats.verified, result.stats.rounds], [3, 3]);
  assert.equal(result.calls.length, genuine.labels.length);
  assert.equal(new Set(result.viz.signatures.map((s) => s.id)).size, 3);
  assert.ok(result.viz.signatures.every((s) => s.same === "收下" && s.spoilt === "拒收"));
  assert.deepEqual(["官方签名", "换个型号读思考", "官方会拒绝的请求", "数字样本"].map((title) => level(result, title)), ["ok", "ok", "ok", "ok"]);
  // 问的是同一道题，带回去的思考和官方给的一字不差，改的那次只差一个字符。
  const questions = result.calls.slice(3, 6).map((c) => c.body.messages[0].content);
  assert.equal(new Set(questions).size, 1);
  const sent = result.calls.flatMap((c) => c.body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []).filter((b) => b.type === "thinking").map((b) => b.signature)));
  const [same, spoilt] = sent;
  assert.equal(same.length, spoilt.length);
  assert.equal([...same].filter((char, i) => char !== spoilt[i]).length, 1);
  assert.ok(!JSON.stringify({ ...result, calls: null }).includes(same.slice(0, 80)), "报告里不留签名原文");
});

test("真伪：各种造假都看得出来", async () => {
  const served = (model) => ({ served: { "claude-opus-5-6": model } });
  const cases = {
    签名重复: [{ signing: "repeat" }, "abnormal", /不止一次/],
    乱编签名但不核对: [{ signing: "loose" }, "abnormal", /改掉一个字符照样能用/],
    乱编签名且忽略思考: [{ signing: "fake" }, "suspicious", /改坏了也没有报错/],
    转发前删掉思考: [{ strip: true }, "suspicious", /改坏了也没有报错/],
    不给签名: [{ signing: "none" }, "suspicious", /没有给签名/],
    三次里有一次不给签名: [{ signing: "partly" }, "suspicious", /问了 3 次，有 1 次没有签名/],
    关掉了思考: [{ depth: 0 }, "suspicious", /思考可能被关掉了/],
    "拿 Sonnet 5.5 冒充": [served("claude-sonnet-5-5"), "abnormal", /不是 Opus 5\.6 写的/],
    "拿 Haiku 5.5 冒充": [served("claude-haiku-5-5"), "abnormal", /不是 Opus 5\.6 写的/],
    "拿 Sonnet 5.6 冒充": [served("claude-sonnet-5-6"), "abnormal", /不是 Opus 5\.6 写的/],
  };
  await Promise.all(Object.entries(cases).map(async ([name, [flags, expected, reason]]) => {
    const { level, summary } = await inspect(flags);
    assert.equal(level, expected, name);
    assert.match(summary, reason, name);
  }));
});

test("真伪：关掉思考时的报错，要和这个型号的官方说法一样", async () => {
  const OFF = "官方会拒绝的请求";
  const refusal = (result) => result.findings.find((f) => f.title === OFF);
  const honest = Object.keys(OFFICIAL).concat("claude-fable-5-1", "claude-fable-5", "claude-opus-5");
  await Promise.all(honest.map(async (model) => assert.equal(level(await inspect({}, { model }), OFF), "ok", model)));
  // 签名那几次是真的，这一次却是别的型号在拒绝：只有一部分请求换了型号。
  const mixed = { "claude-haiku-5-5": /Haiku 5\.5/, "claude-sonnet-5-5": /Sonnet 5\.5/ };
  await Promise.all(Object.entries(mixed).map(async ([refusesAs, name]) => {
    const result = await inspect({ refusesAs });
    assert.deepEqual([result.level, level(result, "官方签名"), refusal(result).level], ["suspicious", "ok", "suspicious"], refusesAs);
    for (const text of [refusal(result).detail, result.summary]) assert.match(text, name);
    assert.match(result.summary, /^签名是真的，但/);
    assert.match(result.short, /报错/);
  }));
  // 整个冒充时，两样旁证都对不上，以更严重的为准。
  const fake = await inspect({ served: { "claude-opus-5-6": "claude-haiku-5-5" } });
  assert.deepEqual([fake.level, refusal(fake).level, fake.short], ["abnormal", "suspicious", "思考不是 Opus 5.6 写的"]);
  // 报错被中转站换成一句空话，或者没有拒绝：看不出原因，不算对得上，也不冤枉它。
  for (const flags of [{ mask: 400 }, { mask: true }, { lenient: true }]) {
    const result = await inspect(flags);
    assert.deepEqual([result.level, refusal(result).level], ["ok", "unknown"], JSON.stringify(flags));
  }
});

test("真伪：几个签名轮着用，和以前的检测一比就露馅", async () => {
  await withMock({ signing: "rotate" }, "anthropic", async (ctx) => {
    const look = (past) => genuine.run({ ...ctx, step, loadBank: bankOf("claude-opus-5-6"), past });
    const first = await look();
    assert.deepEqual([first.level, first.stats.verified], ["ok", 3], "只看一次，三个都不一样");
    const second = await look(new Set(first.viz.signatures.map((s) => s.id)));
    assert.equal(second.level, "abnormal");
    assert.match(second.summary, /在以前的检测里出现过/);
    assert.ok(second.viz.signatures.every((s) => s.repeated));
  });
});

test("真伪：老实的中转站不会被误伤", async () => {
  const cases = { 被拒后自己去掉思考重发: { heal: true }, 把上游的400改成500: { mask: true }, 只支持流式: { streamOnly: true }, 没有别的型号: { only: ["claude-opus-5-6"] }, 不许用别的型号: { only: ["claude-opus-5-6"], turnAway: { status: 403, message: "该分组仅支持 claude-opus-5-6" } }, 说别的型号没有权限: { only: ["claude-opus-5-6"], turnAway: { status: 401, message: "no access to this model" } }, 照收不支持的设置: { lenient: true } };
  await Promise.all(Object.entries(cases).map(async ([name, flags]) => {
    const result = await inspect(flags);
    assert.equal(result.level, "ok", `${name} ${result.summary}`);
    assert.equal(result.stats.verified, 3, name);
  }));
  // 号池换账号时思考会读不到，但改过的签名照样被拒收，签名还是真的。
  const pool = await inspect({ accounts: 3 });
  assert.deepEqual([pool.level, pool.stats.verified, level(pool, "换个型号读思考")], ["ok", 3, "unknown"]);
});

test("真伪：签名和数字样本合起来判断", async () => {
  const look = (name, probability) => inspect({}, { loadBank: bankOf(name, probability) });
  assert.equal((await look("gpt-6-astra")).level, "suspicious", "签名是真的，数字像别家，可能混着用");
  assert.equal((await look("claude-opus-5-6", 0.5)).level, "ok");
  assert.equal((await look("claude-sonnet-5-5", 0.5)).level, "ok", "换型号的结果已经排除了便宜型号");
  assert.equal((await inspect({}, { model: "claude-haiku-5-5", loadBank: bankOf("claude-sonnet-5-5", 0.5) })).level, "unknown", "只能确定是官方，看不准型号");
  const offline = await inspect({}, { loadBank: async () => { throw new Error("下载失败"); } });
  assert.deepEqual([offline.level, offline.stats.verified, offline.calls.length], ["ok", 3, genuine.labels.length - genuine.basic], "参考库下载不了，签名照样能验");
});

test("真伪：不带签名的接口和别家的模型只看数字样本", async () => {
  for (const [api, model] of [["chat", "claude-opus-5-6"], ["anthropic", "gpt-6-astra"]]) {
    const result = await inspect({}, { api, model });
    assert.deepEqual([result.calls.length, result.level, result.viz.signatures], [genuine.basic, "ok", undefined], model);
    assert.equal(genuine.plan({ api, model }), genuine.basic);
  }
  // 老型号没有对照型号，也允许关掉思考，请求会少几次；预告的次数要和实际一样。
  for (const model of ["claude-opus-5-6", "claude-haiku-5-5", "claude-opus-4-8", "claude-haiku-4-5"]) {
    const result = await inspect({}, { model });
    assert.deepEqual([result.calls.length, result.stats.verified], [genuine.plan({ api: "anthropic", model }), 3], model);
  }
});

test("型号规则：对照型号读不了原型号的思考，但读得了更便宜的", () => {
  for (const [writer, reader] of Object.entries(STRANGER)) {
    if (READERS[writer]) assert.ok(!READERS[writer].includes(reader), `${reader} 不该读得了 ${writer}`);
    assert.ok(READERS["claude-haiku-5-5"].includes(reader));
  }
  assert.ok(READERS["claude-sonnet-5-5"].includes(STRANGER["claude-opus-5-6"]));
  assert.deepEqual(["claude-opus-4-5", "claude-haiku-4-5-20251001", "claude-3-7-sonnet", "claude-sonnet-4"].map(isLegacy), [true, true, true, true]);
  assert.deepEqual(["claude-opus-4-6", "claude-sonnet-5", "claude-opus-5-6"].map(isLegacy), [false, false, false]);
  assert.deepEqual(["claude-opus-5-6", "anthropic/claude-haiku-4.5", "gpt-6"].map(nice), ["Opus 5.6", "Haiku 4.5", "gpt-6"]);
});

test("型号规则：认得出三种拒绝的说法，中转站转述过也行", () => {
  for (const model of ["claude-opus-5-6", "claude-sonnet-5-5", "claude-haiku-5-5"]) {
    const text = refuseOff(model, "xhigh");
    for (const retold of [text, `HTTP 400：${text} (request id: 1)`, JSON.stringify(JSON.stringify({ message: text })), text.replaceAll("'", "&#39;")]) assert.equal(refusalIn(retold), refusalOf(model), retold);
  }
  for (const text of ["invalid effort 'xhigh', expected one of low, medium, high", "thinking.type must be one of: enabled, disabled", "Unsupported parameter: thinking", "upstream error"]) assert.equal(refusalIn(text), undefined, text);
  assert.deepEqual(["claude-opus-4-8", "claude-sonnet-5", "gpt-6"].map(refusalOf), [undefined, undefined, undefined], "这些型号照收，不测这一项");
});

test("判分", () => {
  assert.ok(ability.grade("ANSWER: 1,234", "1234"));
  assert.ok(ability.grade("**ANSWER: `Ava, Ben`**", "Ava,Ben"));
  assert.ok(!ability.grade("ANSWER: 12", "123"));
  assert.ok(!ability.grade("the answer is 123", "123"));
  assert.ok(ability.grade("ANSWER: 1\nANSWER: 2", "2"));
});

test("指纹：模型名归一和结论", () => {
  assert.equal(canonical("anthropic/claude-opus-5.6"), "claude-opus-5-6");
  assert.equal(canonical("claude-haiku-4-5-20251001"), "claude-haiku-4-5");
  assert.equal(canonical("[官转] anthropic.claude-opus-5-6-v1:0"), "claude-opus-5-6");
  const analysis = (model, name, probability, others = []) => ({ decision: "scored", probability, results: [{ model, display_name: name, family_name: "", probability }, ...others.map((m) => ({ model: m, display_name: m, family_name: "", probability: 0 }))] });
  const opus = ["claude-opus-5-6"];
  assert.equal(fingerprint.judge(analysis("claude-opus-5-6", "Claude Opus 5.6", 0.93), "claude-opus-5.6").level, "ok");
  assert.equal(fingerprint.judge(analysis("qwen3-max", "Qwen3 Max", 0.93, opus), "claude-opus-5-6").level, "abnormal");
  assert.equal(fingerprint.judge(analysis("claude-haiku-5-5", "Claude Haiku 5.5", 0.93, opus), "claude-opus-5-6").level, "suspicious");
  assert.equal(fingerprint.judge(analysis("claude-haiku-5-5", "Claude Haiku 5.5", 0.93), "claude-opus-9").level, "unknown");
  assert.equal(fingerprint.judge(analysis("qwen3-max", "Qwen3 Max", 0.4, opus), "claude-opus-5-6").level, "unknown");
  assert.equal(fingerprint.judge({ decision: "unscorable", probability: null, results: [] }, "x").level, "unknown");
});

test("指纹：参考库里的新家族、合并条目和日期版本", () => {
  const judge = (claimed, ...entries) => fingerprint.judge({ decision: "scored", probability: entries[0][2], results: entries.map(([name, family_name, probability]) => ({ model: name.split("/")[0], display_name: name, family_name, probability })) }, claimed);
  const opus = ["claude-opus-5.6", "Claude", 0.02];
  for (const [name, family] of [["hy4.1-flash", "Hunyuan"], ["muse-ember", "Muse"], ["step-5", "Step"], ["SWE-2.1", "SWE"], ["ergo-1.0", "Amazon Ergo"]]) {
    const { level, summary } = judge("claude-opus-5-6", [name, family, 0.93], opus);
    assert.equal(level, "abnormal", name);
    assert.match(summary, /家族都不同/);
    assert.equal(judge(name, [name, family, 0.93], opus).level, "ok", name);
  }
  assert.equal(judge("step-6", ["claude-opus-5.6", "Claude", 0.93]).level, "unknown", "不认识的模型只说库里没有");
  for (const name of ["gpt-6-astra", "gpt-6.1-sol", "openai/gpt-6.1-sol"]) assert.equal(judge(name, ["gpt-6-astra/6.1-sol", "GPT", 0.93]).level, "ok", name);
  const dated = [["deepseek-v4.1-flash-1214", "DeepSeek", 0.5], ["deepseek-v4.1-flash", "DeepSeek", 0.4], ["deepseek-v4.1-flash-1017", "DeepSeek", 0.05]];
  assert.deepEqual([judge("deepseek-v4.1-flash", ...dated).level, judge("deepseek-v4.1-flash", ...dated).stats.probability], ["ok", 95]);
  assert.equal(judge("deepseek-v4.1-flash-1017", ["deepseek-v4.1-flash-1214", "DeepSeek", 0.9], ["deepseek-v4.1-flash-1017", "DeepSeek", 0.05]).level, "suspicious");
});

test("流式还原：Messages 的工具调用和 Responses", () => {
  const sse = (events) => events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const a = parseReply("anthropic", assembleStream("anthropic", sse([
    { type: "message_start", message: { model: "m", usage: { input_tokens: 9 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", name: "t", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"a":' } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "1}" } },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } },
  ])));
  assert.deepEqual([a.toolCall, a.usage.input, a.usage.output], [{ name: "t", args: { a: 1 } }, 9, 4]);
  const signed = assembleStream("anthropic", sse([
    { type: "message_start", message: { model: "m", usage: { input_tokens: 9 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hm" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "abc" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 0, output_tokens: 4 } },
  ]));
  assert.deepEqual(signed.content, [{ type: "thinking", thinking: "hm", signature: "abc" }], "带回去的思考块不能多出别的字段");
  assert.deepEqual([parseReply("anthropic", signed).signatures, signed.usage.input_tokens], [["abc"], 9]);
  const r = parseReply("responses", assembleStream("responses", sse([
    { type: "response.output_item.done", item: { type: "message", content: [{ type: "output_text", text: "hi" }] } },
    { type: "response.completed", response: { model: "m", status: "completed", output: [], usage: { input_tokens: 3, output_tokens: 1 } } },
  ])));
  assert.deepEqual([r.text, r.usage.input], ["hi", 3]);
});
