// 降智：同一套难题，和官方比思考了多少、答对了几道。
// 新型号做题几乎都是满分，光看对错分不出高低；思考强度被调低或者换成别的型号时，思考量会明显变少或变多。
import { isFatal } from "../client.mjs";
import { canonical } from "../models.mjs";
import { queue } from "../queue.mjs";
import { finding, tag, worst } from "../verdict.mjs";
import { MEASURED, OFFICIAL, QUESTIONS } from "./official.mjs";

export const labels = QUESTIONS.map((q) => q.kind);

/** 官方基准只能和 Messages 接口比，别的接口指定不了思考强度。 */
export function officialFor(target) {
  const found = target.api === "anthropic" && OFFICIAL[canonical(target.model)];
  return found ? { ...found, total: QUESTIONS.length, source: "官方", at: MEASURED, official: true } : null;
}

export function grade(text, answer) {
  const found = [...text.matchAll(/ANSWER\s*[:：]\s*(.+)/gi)].at(-1)?.[1];
  if (!found) return false;
  const clean = (value) => value.toLowerCase().replace(/\*|`|\$|"|\s|\.$/g, "").replace(/(?<=\d),(?=\d{3}(\D|$))/g, "").replace(/\.$/, "");
  return clean(found) === clean(answer);
}

/** 单侧 Fisher 精确检验：两边水平相同时，被测一方差成这样的概率。 */
export function fisher(passA, totalA, passB, totalB) {
  const logFact = (n) => { let s = 0; for (let i = 2; i <= n; i++) s += Math.log(i); return s; };
  const choose = (n, k) => logFact(n) - logFact(k) - logFact(n - k);
  const pass = passA + passB;
  let p = 0;
  for (let k = Math.max(0, pass - totalB); k <= passA; k++) p += Math.exp(choose(totalA, k) + choose(totalB, pass - k) - choose(totalA + totalB, pass));
  return Math.min(1, p);
}

const whole = (r) => !r.error && !r.truncated;

export async function run({ client, target, step, baseline }) {
  const messages = target.api === "anthropic";
  let done = 0;
  step(`答题 0/${QUESTIONS.length}`);
  const results = await queue(QUESTIONS.map(({ kind, q, a }) => async () => {
    const row = { kind, answer: a };
    try {
      const reply = await client.send({ label: kind, system: "You are a helpful assistant.", messages: [{ role: "user", content: `${q}\n\nWork it out, then end with one line in the form ANSWER: <answer>` }], effort: "high", maxTokens: messages ? 32_000 : 16_000, stream: true, timeoutMs: 600_000 });
      if (reply.refused) Object.assign(row, { error: "被官方的安全机制拦下" });
      const { thinking = null, output = null } = reply.usage ?? {};
      Object.assign(row, { reply, pass: grade(reply.text, a), truncated: reply.truncated, thought: thinking, output, idle: messages && thinking === 0 && !reply.signatures.length });
    } catch (error) {
      if (isFatal(error)) throw error;
      row.error = error.message;
    }
    step(`答题 ${++done}/${QUESTIONS.length}`);
    return row;
  }));
  const base = officialFor(target) ?? (baseline?.output?.length === QUESTIONS.length ? baseline : null);
  return judge(results, base, !messages && canonical(target.model) in OFFICIAL ? "内置的官方数据只能和 Anthropic 接口比，换成它再测才看得出是否降智。" : undefined);
}

export function judge(results, base, why = "这个型号没有内置的官方数据，看不出是否降智。") {
  const graded = results.filter(whole);
  const passed = graded.filter((r) => r.pass).length;
  const pick = (key) => (graded.length && graded.every((r) => r[key] != null) ? results.map((r) => (whole(r) ? r[key] : null)) : null);
  const mine = { thought: pick("thought"), output: pick("output") };
  // 两边都有思考量就比思考量，否则比全部输出。
  const by = mine.thought && (!base || base.thought) ? "thought" : "output";
  const what = by === "thought" ? "思考量" : "输出量";
  const pairs = results.flatMap((_, i) => (mine[by]?.[i] != null && base?.[by]?.[i] ? [[mine[by][i], base[by][i]]] : []));
  const sum = (at) => pairs.reduce((total, pair) => total + pair[at], 0);
  const share = pairs.length >= 5 ? sum(0) / sum(1) : null;

  results.forEach((r, i) => {
    const amount = mine[by]?.[i] == null ? "" : `，${by === "thought" ? "思考" : "输出"} ${mine[by][i]} token${base?.[by]?.[i] ? `，官方 ${base[by][i]}` : ""}`;
    tag(r.reply, whole(r) ? (r.pass ? "ok" : "miss") : "unknown", r.error ?? (r.truncated ? "回答被截断" : `${r.pass ? "答对" : "答错"}${amount}`));
  });
  const viz = {
    by,
    cells: results.map((r, i) => ({ kind: r.kind, state: whole(r) ? (r.pass ? "pass" : "fail") : "error", value: mine[by]?.[i] ?? null, official: base?.[by]?.[i] ?? null })),
    baseline: base ? { passed: base.passed, total: base.total, source: base.source, at: base.at, official: Boolean(base.official) } : null,
  };
  const stats = { passed, total: graded.length, ...mine, share: share === null ? null : Math.round(share * 100) };
  const evidence = results.map((r, i) => ({ 题型: r.kind, 结果: r.error ? `出错：${r.error}` : r.truncated ? "回答被截断" : r.pass ? "对" : "错", 思考: r.thought ?? null, 输出: r.output ?? null, [`官方${by === "thought" ? "思考" : "输出"}`]: base?.[by]?.[i] ?? null, 标准答案: r.answer, 回答结尾: r.reply?.text.slice(-200) ?? null }));
  const unsure = (summary, detail) => ({ level: "unknown", short: "没有可以对比的结果", summary, findings: [finding("unknown", "答题", detail, evidence)], viz, stats });
  if (graded.length < results.length * 0.75) return unsure(`只有 ${graded.length}/${results.length} 题得到完整回答，没法对比。`, "出错或被截断的题太多。");
  if (!base) return unsure(`答对 ${passed}/${graded.length} 题。${why}`, "先用官方或可信渠道测同一个模型，并设为基准，之后再测就能对比。");

  const p = fisher(passed, graded.length, base.passed, base.total);
  const right = `答对 ${passed}/${graded.length} 题，${base.source}是 ${base.passed}/${base.total}`;
  const score = p < 0.01 ? "abnormal" : p < 0.05 ? "suspicious" : "ok";
  const depth = share === null ? "unknown" : share < 0.5 ? "abnormal" : share < 0.8 || share > 1.6 ? "suspicious" : "ok";
  const idle = graded.filter((r) => r.idle).length;
  const verdict = share === null ? `中转站没有上报用量，比不了${what}。`
    : share < 0.8 ? `${what}只有${base.source}的 ${stats.share}%，${share < 0.5 ? "思考被大幅压缩了，或者换成了别的模型。" : "思考强度可能被调低了，建议重测确认。"}`
    : share > 1.6 ? `${what}是${base.source}的 ${stats.share}%，不像同一个型号，也可能是虚报用量。`
    : `${what}是${base.source}的 ${stats.share}%，差别在正常波动范围内。`;
  return {
    level: worst([score, depth, idle ? "suspicious" : null]),
    short: `${what}和${base.source}比。答对 ${passed}/${graded.length}`,
    summary: `${verdict}${right}${score === "ok" ? "。" : "，明显更差。"}${idle ? `有 ${idle} 题完全没有思考，官方每题都会思考。` : ""}`,
    findings: [
      finding(idle && depth === "ok" ? "suspicious" : depth, what, `和${base.source}做同一套题比总量。同一个型号重测一次，前后大约差一成。`, evidence),
      finding(score, "答题", `${right}。如果两边水平相同，出现这种差距的概率约 ${(p * 100).toFixed(0)}%。`),
    ],
    viz,
    stats,
  };
}
