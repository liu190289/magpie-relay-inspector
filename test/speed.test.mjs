import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "../lib/client.mjs";
import { QUESTIONS } from "../lib/probes/official.mjs";
import { summarizeJob } from "../lib/runner.mjs";
import { byLine, stopwatch } from "../lib/speed.mjs";
import { startMock } from "./mock-relay.mjs";

const open = (type) => ({ type: "content_block_start", content_block: { type } });
const text = (value) => ({ type: "content_block_delta", delta: { type: "text_delta", text: value } });
const signed = { type: "content_block_delta", delta: { type: "signature_delta", signature: "abc" } };
const empty = { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "" } };
/** 从 from 写到 to，分 parts 批送来，每批都是写完才到。 */
const write = (from, to, parts, wrap = text) => Array.from({ length: parts }, (_, i) => [from + ((to - from) * (i + 1)) / parts, wrap("four words of text. ".repeat(100 / parts))]);
/** 按时刻放一遍流式事件，读出首字和速度。 */
const measure = (events, usage) => {
  const watch = stopwatch(0);
  for (const [at, event] of events) watch.see(event, at);
  return watch.read(usage);
};
const near = (got, want) => assert.ok(Math.abs(got - want) <= want * 0.02, `${got} 应该接近 ${want}`);

// 真实情况都是：800 毫秒开始思考，每秒 200 token，思考 3000 token，再写 400 token 正文。
const thinking = [[800, open("thinking")], [15_800, empty], [15_800, signed], [15_800, open("text")]];
const usage = { output: 3400, thinking: 3000 };

test("测速：思考藏着时，首字从思考开始算，速度不会虚高", () => {
  const late = measure([...thinking, ...write(15_800, 17_800, 100)], usage);
  assert.equal(late.ttftMs, 800);
  near(late.tps, 200);
  const early = measure([[800, open("thinking")], ...[1200, 6000, 12_000].map((at) => [at, empty]), ...thinking.slice(1), ...write(15_800, 17_800, 100)], usage);
  assert.deepEqual(early, late, "思考期间有没有空事件，结果都一样");
  near(measure([...thinking, ...write(15_800, 17_800, 4)], usage).tps, 200);
  for (const parts of [1, 4, 100]) near(measure([...thinking, ...write(15_800, 17_800, parts)], { output: 3400, thinking: null }).tps, 200);
  for (const answer of [[[15_850, text("ANSWER: 51")]], [[15_900, text("ANSWER")], [16_300, text(": 51")]]]) near(measure([...thinking, ...answer], { output: 3010, thinking: 3000 }).tps, 200);
});

test("测速：量不准的不给数", () => {
  const answer = write(15_800, 17_800, 100);
  assert.deepEqual(measure(answer, { output: 3400, thinking: null }), { ttftMs: 15_820, tps: null }, "思考没传过来，也没上报");
  assert.deepEqual(measure([[900, open("text")], [1000, text("OK")]], { output: 4, thinking: 0 }), { ttftMs: 1000, tps: null }, "只回一个词；正文块提前打开不算首字");
  assert.equal(measure([[800, open("thinking")], [800, signed], ...answer.map(([, e]) => [801, e])], usage).tps, null, "一下子全到");
  assert.equal(measure(answer.map(([, e], i) => [15_800 + i, e]), { output: 1000, thinking: 0 }).tps, null, "攒好的长回答一次放出来，光传就要 0.1 秒");
  assert.deepEqual(measure([], usage), { ttftMs: null, tps: null }, "不是流式");
});

test("测速：流断在半路的不给速度，用量是重来那次的", () => {
  const events = [[700, { type: "message_start" }], ...thinking, ...write(15_800, 17_800, 100)];
  assert.deepEqual(measure(events, usage), { ttftMs: 800, tps: null });
  near(measure([...events, [17_800, { type: "message_delta" }]], usage).tps, 200);
});

test("测速：中转站乱写什么，都不会让插件出错", () => {
  const shapes = (x) => [
    x, { type: x }, { type: "content_block_start", content_block: x }, { type: "content_block_start", content_block: { type: x } },
    { type: "content_block_delta", delta: x }, { type: "content_block_delta", delta: { type: x, text: x } }, { type: "response.output_text.delta", delta: x },
    { type: "response.output_item.added", item: x }, { choices: x }, { choices: [x] }, { choices: [{ delta: { content: x, tool_calls: x } }] },
  ];
  const events = [null, 5, "x", [], { toString: 1 }].flatMap(shapes).map((event, at) => [at, event]);
  assert.equal(typeof measure(events, usage).ttftMs, "number");
});

test("测速：OpenAI 两种接口也认得", () => {
  const chat = (delta) => ({ choices: [{ delta }] });
  const hidden = measure([[100, chat({ role: "assistant", content: "" })], ...write(15_800, 17_800, 100, (content) => chat({ content }))], usage);
  assert.equal(hidden.ttftMs, 15_820, "这种接口不说什么时候开始思考，首字就是第一个看得见的字");
  near(hidden.tps, 200);
  // 思考 3000 token、正文 400 token，字数也照这个比例来。
  for (const [a, b] of [[100, 100], [4, 2]]) near(measure([...write(800, 15_800, a, (t) => chat({ reasoning_content: t.repeat(7.5) })), ...write(15_800, 17_800, b, (content) => chat({ content }))], { output: 3400, thinking: null }).tps, 200);
  const item = (type) => ({ type, item: { type: "reasoning" } });
  const responses = measure([[800, item("response.output_item.added")], [15_800, item("response.output_item.done")], ...write(15_800, 17_800, 100, (delta) => ({ type: "response.output_text.delta", delta }))], usage);
  assert.equal(responses.ttftMs, 800);
  near(responses.tps, 200);
});

test("测速：请求晚发出的时间不算，断在半行的数据能接上", () => {
  const watch = stopwatch(0);
  watch.see(text("第一次发到一半断了"), 300);
  watch.restart(1000);
  for (const [at, event] of write(1500, 3500, 100)) watch.see(event, at);
  assert.equal(watch.read({ output: 400, thinking: 0 }).ttftMs, 520);
  near(watch.read({ output: 400, thinking: 0 }).tps, 200);

  const got = [];
  const feed = byLine((line, at) => got.push([line, at]));
  assert.deepEqual([feed("ab", 1), feed("c\nde\nf", 2), feed("\n", 3)], [2, 1, 0]);
  assert.deepEqual(got, [["abc", 2], ["de", 2], ["f", 3]]);
});

test("测速：平均速度只算量得准的请求", () => {
  const entry = (ttftMs, tps) => ({ ms: 1000, ttftMs, tps, usage: { input: 10, output: 5 } });
  const { perf } = summarizeJob({ target: { model: "claude-opus-5-6" }, checks: [{ trace: [entry(900, null), entry(null, null), entry(1100, 180), entry(1000, 220)] }] });
  assert.deepEqual(perf, { samples: 4, avgMs: 1000, avgTtftMs: 1000, avgTps: 200 });
});

test("测速：直连按真实节奏回复的中转站", async () => {
  const mock = await startMock({}, { delay: 200, tps: 2000 });
  try {
    const { q } = QUESTIONS.at(-1);
    const client = createClient({ baseUrl: mock.url, api: "anthropic", key: mock.key, model: "claude-opus-5-6" });
    const { ttftMs, tps, usage } = await client.send({ messages: [{ role: "user", content: `${q}\n\nANSWER: <answer>` }], effort: "high", stream: true });
    assert.ok(usage.thinking > 2500, "先思考一秒多");
    assert.ok(ttftMs > 100 && ttftMs < 1200, `真实是 200 毫秒，量到 ${ttftMs}`);
    assert.ok(tps > 400 && tps < 5000, `真实是每秒 2000，量到 ${tps}`);
  } finally {
    await mock.close();
  }
});
