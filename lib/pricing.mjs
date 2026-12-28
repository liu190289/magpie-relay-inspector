// 官方公开价，以及每项检测大概要用多少 token。检测前的预估和检测后的折算都从这里来，真实扣费要看中转站的倍率。
import { canonical } from "./models.mjs";
import { OFFICIAL } from "./probes/official.mjs";
import { applies } from "./probes/signature.mjs";

/**
 * [型号, 输入, 输出, 缓存读取]，美元 / 百万 token，2026 年 12 月 28 日对过各家官网。从上往下，第一个对得上的算数。
 * Claude 和 GPT 按档定价，没单独列出的按同一档的最新一代算；别家没列出的不报价，免得给出差好几倍的数。
 */
const PRICES = [
  [/(fable|mythos)-5$/, 10, 50, 1],
  [/(fable|mythos)-5-1/, 10, 50, 0.25],
  [/fable|mythos/, 8, 40, 0.2],
  [/opus-(4(-[01])?$|3)/, 15, 75, 1.5],
  [/opus-(4-|5$)/, 5, 25, 0.5],
  [/opus/, 4, 20, 0.2],
  [/sonnet-[34]/, 3, 15, 0.3],
  [/sonnet-5$/, 2, 10, 0.2],
  [/sonnet/, 2, 10, 0.1],
  [/haiku-3-5/, 0.8, 4, 0.08],
  [/haiku-4/, 1, 5, 0.1],
  [/haiku/, 0.1, 0.5, 0.01],

  [/^gpt-6-astra/, 10, 50, 1],
  [/^gpt-.*astra/, 8, 40, 0.4],
  [/^gpt-5-(5$|6-sol)/, 5, 30, 0.5],
  [/^gpt-6-sol/, 2, 10, 0.2],
  [/^gpt-.*sol/, 2, 10, 0.1],
  [/^gpt-5-6-terra/, 2, 12, 0.2],
  [/^gpt-.*terra/, 1, 5, 0.05],
  [/^gpt-5-6-luna/, 0.2, 1.2, 0.02],
  [/^gpt-.*luna/, 0.1, 0.5, 0.01],
  [/^gpt-5-4$/, 2.5, 15, 0.25],
  [/^gpt-5-4-mini$/, 0.75, 4.5, 0.075],
  [/^gpt-5-(2|3-codex)$/, 1.75, 14, 0.175],

  [/^gemini-4-(carbon|argon)$/, 4, 20, 0.2],
  [/^gemini-4-neon$/, 3, 15, 0.15],
  [/^gemini-(helium|4-hydrogen)$/, 1.5, 7.5, 0.075],
  [/^gemini-3-1-pro$/, 2, 12, 0.2],
  [/^gemini-3-[68]-flash$/, 1.5, 7.5, 0.15], // 2026 年底前半价
  [/^gemini-3-5-flash-lite$/, 0.3, 2.5, 0.03],
  [/^grok-4-5$/, 2, 6, 0.3],
  [/^grok-4-[67]$/, 2, 6, 0.5],

  [/^deepseek-(v4-(1-)?)?flash/, 0.15, 0.6, 0.003], // 高峰时段翻倍
  [/^deepseek-v4-pro/, 0.66, 1.98, 0.022],
  [/^glm-5-[1-4]$/, 1.4, 4.4, 0.26],
  [/^glm-5-3-flash$/, 0.15, 0.5, 0.03],
  [/^kimi-k3-1-pro$/, 2, 10, 0.2],
  [/^kimi-k3$/, 3, 15, 0.3],
  [/^minimax-m4$/, 0.8, 3.1, 0.05],
  [/^minimax-m3$/, 0.3, 1.2, 0.06],
  [/^qwen4-max$/, 1.5, 4.5, 0.075], // 千问官网没写缓存读取的价，这两个取自 models.dev
  [/^qwen3-8-max$/, 2, 6, 0.25],
];

/** 按官价折算成美元，input 是含缓存读写的全部输入。不认识的型号返回 null。写缓存按官方 5 分钟那一档，是输入价的 1.25 倍。 */
export function costOf(model, { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 }) {
  // 有的中转站把型号写成 claude-4.5-sonnet，或者在后面带上思考强度。
  const name = canonical(model).replace(/-xhigh$/, "").replace(/^claude-(\d(?:-\d)?)-([a-z]+)/, "claude-$2-$1");
  const [, inPrice, outPrice, readPrice] = PRICES.find(([pattern]) => pattern.test(name)) ?? [];
  if (inPrice === undefined) return null;
  const fresh = Math.max(0, input - cacheRead - cacheWrite);
  return ((fresh + cacheWrite * 1.25) * inPrice + cacheRead * readPrice + output * outPrice) / 1e6;
}

/** 开始检测前的预估：每项大概输出多少 token，按官价多少美元。 */
export function estimate(target, { quick = false } = {}) {
  const typical = {
    injection: { input: 3000, output: 500 },
    fingerprint: !applies(target) ? { input: 1200, output: 1600 } : quick ? { input: 3500, output: 2200 } : { input: 9000, output: 5800 },
    // 各型号做同一套题，输出量能差三倍多，有官方实测的就用实测的。
    ability: { input: 4500, output: OFFICIAL[canonical(target.model)]?.output?.reduce((sum, n) => sum + n, 0) ?? 14_000 },
    // 一份约 13,000 token 的内容：两次是新的，要写缓存，其余几次读缓存。
    cache: { input: quick ? 52_000 : 65_000, cacheWrite: 26_000, cacheRead: quick ? 26_000 : 39_000, output: 120 },
  };
  return Object.fromEntries(Object.entries(typical).map(([id, usage]) => [id, { output: usage.output, usd: costOf(target.model, usage) }]));
}
