import { randomBytes } from "node:crypto";
import { finding, tag } from "../verdict.mjs";

export const labels = ["首次发送", "重复第 1 次", "重复第 2 次", "重复第 3 次", "全新内容"];
export const requests = labels.length;
const REPEATS = 3;
export const plan = (_target, { quick = false } = {}) => (quick ? 4 : labels.length);

/** Claude 各模型的最低缓存长度最高是 4096 token，这里超过 5000 个词，一定够长。随机编号放最前面，保证前缀从没出现过。 */
export function buildPrefix() {
  const id = randomBytes(8).toString("hex");
  const lines = Array.from({ length: 480 }, (_, i) => `Record ${i + 1}: warehouse shelf ${(i * 37) % 911} holds ${(i * 53) % 677} units of item ${(i * 71) % 997}.`);
  return `Session ${id}. Reference table follows.\n${lines.join("\n")}`;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function run({ client, target, step, waitMs = 2500, quick = false }) {
  const count = quick ? 2 : REPEATS;
  const ask = (label, system) => client.send({ label: labels[label], system, cache: true, maxTokens: 1024, messages: [{ role: "user", content: "Reply with the single word OK." }] });
  const prefix = buildPrefix();
  step("写入缓存");
  const first = await ask(0, prefix);
  const repeats = [];
  for (let i = 0; i < count; i++) {
    step(`读取缓存 ${i + 1}/${count}`);
    await pause(waitMs);
    repeats.push(await ask(i + 1, prefix));
  }
  step("用全新内容对照");
  const control = await ask(4, buildPrefix());
  return judge({ first, repeats, control, explicit: target.api === "anthropic" });
}

export function judge({ first, repeats, control, explicit }) {
  const row = (name, r) => ({ 请求: name, 输入: r.usage?.input ?? null, 缓存读取: r.usage?.cacheRead ?? null, 缓存写入: r.usage?.cacheWrite ?? null, 毫秒: r.ms });
  const evidence = [row("首次", first), ...repeats.map((r, i) => row(`重复 ${i + 1}`, r)), row("全新内容", control)];
  const viz = [["首次", first], ...repeats.map((r, i) => [`重复 ${i + 1}`, r]), ["全新内容", control]].map(([name, r]) => ({ name, input: r.usage?.input ?? null, read: r.usage?.cacheRead ?? null }));
  const ratio = (r) => (r.usage?.input ? (r.usage.cacheRead || 0) / r.usage.input : 0);
  const share = (r) => (r.usage?.cacheRead == null ? "没有上报缓存" : `${Math.round(ratio(r) * 100)}% 来自缓存`);
  const missed = repeats.every((r) => r.usage?.cacheRead == null) ? "unknown" : explicit && !repeats.some((r) => ratio(r) >= 0.5) ? "abnormal" : "suspicious";
  for (const r of repeats) tag(r, ratio(r) >= 0.5 ? "ok" : missed, share(r));
  for (const r of [first, control]) tag(r, ratio(r) >= 0.5 ? "abnormal" : "ok", share(r));
  if (repeats.every((r) => r.usage?.cacheRead == null)) {
    return { level: "unknown", summary: "中转站没有上报缓存字段，看不出有没有命中。", findings: [finding("unknown", "缓存字段", "回复的用量里没有缓存读取数。", evidence)], viz };
  }
  const findings = [];
  const hits = repeats.filter((r) => ratio(r) >= 0.5);
  const average = hits.length ? Math.round((hits.reduce((sum, r) => sum + ratio(r), 0) / hits.length) * 100) : 0;
  if (hits.length === repeats.length) findings.push(finding("ok", "重复内容命中", `${repeats.length} 次重复全部命中，命中时平均 ${average}% 的输入来自缓存。`, evidence));
  else if (hits.length) findings.push(finding("suspicious", "重复内容命中", `${repeats.length} 次重复只命中 ${hits.length} 次，请求可能被分到了不同的上游账号。`, evidence));
  else if (explicit) findings.push(finding("abnormal", "重复内容命中", "已标记缓存的相同内容一次都没有命中，长对话会一直按全价计费。", evidence));
  else findings.push(finding("suspicious", "重复内容命中", "相同内容一次都没有命中。这类接口的缓存不保证命中，建议隔一会儿重测。", evidence));
  // 随机前缀不可能被缓存过。开头少量命中可能来自中转站自己插入的固定内容。
  for (const [name, r] of [["首次请求", first], ["全新内容", control]]) {
    if (ratio(r) >= 0.5) findings.push(finding("abnormal", `${name}不应命中`, `从没发过的内容却报了 ${Math.round(ratio(r) * 100)}% 命中，缓存数据不真实。`));
    else if ((r.usage?.cacheRead || 0) > 200) findings.push(finding("suspicious", `${name}不应命中`, `从没发过的内容却命中了 ${r.usage.cacheRead} 个 token，中转站可能在前面加了固定内容。`));
  }
  const level = findings.some((f) => f.level === "abnormal") ? "abnormal" : findings.some((f) => f.level === "suspicious") ? "suspicious" : "ok";
  const summary = { ok: `缓存正常，命中时约 ${average}% 的输入来自缓存。`, suspicious: "缓存不稳定，或数据有疑点。", abnormal: "缓存没有生效，或上报的数据不真实。" }[level];
  return { level, summary, findings, viz, stats: { hitRate: average, hits: hits.length, repeats: repeats.length } };
}
