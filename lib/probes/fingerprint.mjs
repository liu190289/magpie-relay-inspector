import { join } from "node:path";
import { generateChallenges, loadDetector, parseNumbers } from "../../vendor/lmfpd-sdk/index.js";
import { canonical, familyOf } from "../models.mjs";
import { queue } from "../queue.mjs";
import { clip, finding, tag } from "../verdict.mjs";

export const labels = ["数字样本 1", "数字样本 2", "数字样本 3"];
export const requests = labels.length;
let detector;
let loadedAt = 0;

/** 参考库每天更新，检测库会在后台下载新的。隔一小时重新读一次文件，Magpie 一直开着也用得上新的。 */
function load(dataDir) {
  if (Date.now() - loadedAt > 3600_000) [detector, loadedAt] = [undefined, Date.now()];
  return (detector ??= loadDetector({ cache: join(dataDir, "fingerprint-bank.bin") }).catch((error) => {
    detector = undefined;
    throw new Error(`指纹参考库下载失败：${error.message}`);
  }));
}

/**
 * 参考库里的这一条是不是 name 这个模型。
 * 分不开的模型在库里会合成一条，写成 gpt-6-astra/6.1-sol；同一个模型还会有带日期的版本，比如 deepseek-v4.1-flash-1214。
 */
function isModel(entry, name) {
  const [first, ...rest] = entry.display_name.split("/");
  const names = [entry.model, first, ...rest.flatMap((part) => [part, `${first.split("-")[0]}-${part}`])].map(canonical);
  return names.some((n) => [n, n.replace(/-\d{4}$/, "")].includes(canonical(name)));
}

/** seen：把这几次回答里的签名也收集起来，验签名时一起查有没有重复。 */
export async function run({ client, target, step, dataDir, loadBank = load, seen = [] }) {
  step("准备指纹参考库");
  const bank = await loadBank(dataDir);
  const challenges = generateChallenges(requests);
  let done = 0;
  step(`采集数字样本 0/${requests}`);
  const replies = await queue(challenges.map((challenge, i) => async () => {
    const reply = await client.send({ label: labels[i], messages: [{ role: "user", content: challenge.prompt }], maxTokens: 16_000 });
    step(`采集数字样本 ${++done}/${requests}`);
    return reply;
  }));
  seen.push(...replies.flatMap((r) => r.signatures ?? []));
  const drawn = replies.map((r, i) => parseNumbers(r.text).slice(0, challenges[i].expected_count));
  const samples = replies.map((r, i) => ({ 要求: challenges[i].expected_count, 收到: drawn[i].length, 原文: clip(r.text, 400) }));
  const outputs = drawn.map((numbers, i) => ({ text: numbers.join(", "), expected_count: challenges[i].expected_count }));
  const analysis = bank.analyze(outputs);
  const results = analysis.results || [];
  const row = (r) => ({ name: r.display_name, probability: r.probability });
  // 选的模型没进前五时，也要让人看到它排在哪里。
  const at = results.findIndex((r) => isModel(r, target.model));
  const viz = { numbers: drawn, ranking: results.slice(0, 5).map(row), claimed: at < 0 ? null : { ...row(results[at]), rank: at + 1, of: results.length } };
  const result = judge(analysis, target.model, { samples, reported: replies[0].model, builtAt: bank.builtAt });
  replies.forEach((r, i) => tag(r, result.level, `写下 ${drawn[i].length} 个数字`));
  return { ...result, viz };
}

export function judge(analysis, claimed, { samples, reported, builtAt } = {}) {
  const ranking = (analysis.results || []).slice(0, 5).map((r) => ({ 模型: r.display_name, 概率: r.probability === null ? null : `${(r.probability * 100).toFixed(1)}%` }));
  const base = { evidence: { 声称: claimed, 接口返回的模型名: reported ?? null, 候选: ranking, 参考库日期: builtAt, 样本: samples } };
  if (analysis.decision !== "scored" || analysis.probability === null) {
    return { level: "unknown", summary: "有效样本不足，无法比对指纹。", findings: [finding("unknown", "数字样本", "模型返回的数字太少，或不像模型自己写的。", base.evidence)] };
  }
  const top = analysis.results[0];
  const same = analysis.results.filter((r) => isModel(r, claimed));
  const [entry] = same;
  // 同一个模型的几个日期版本会分走概率，要加在一起看。
  const percent = Math.round((entry === top ? same.reduce((sum, r) => sum + r.probability, 0) : analysis.probability) * 100);
  // 家族以参考库写的为准，声称的模型不在库里时才看名字猜。
  const claimedFamily = entry?.family_name ? familyOf(entry.family_name) || entry.family_name : familyOf(claimed);
  const topFamily = familyOf(top.family_name) || top.family_name || familyOf(top.model);
  let level;
  let detail;
  if (entry === top) {
    level = percent >= 75 ? "ok" : "unknown";
    detail = percent >= 75 ? `最像 ${top.display_name}（${percent}%），与声称的一致。` : `最像声称的模型，但只有 ${percent}% 把握。`;
  } else if (claimedFamily && topFamily && claimedFamily !== topFamily && percent >= 75) {
    level = "abnormal";
    detail = `最像 ${top.display_name}（${percent}%），和 ${claimed} 连模型家族都不同。`;
  } else if (!entry) {
    level = "unknown";
    detail = `最像 ${top.display_name}（${percent}%）。参考库里没有 ${claimed}，没法对比。`;
  } else if (percent >= 75) {
    level = "suspicious";
    detail = `最像 ${top.display_name}（${percent}%），不是 ${claimed}。同家族的模型容易混淆，请多测几次。`;
  } else {
    level = "unknown";
    detail = `最像 ${top.display_name}，但只有 ${percent}% 把握，不足以判断。`;
  }
  return { level, summary: detail, findings: [finding(level, "数字样本", "概率只在参考库收录的模型之间分配，只能当旁证。", base.evidence)], stats: { top: top.display_name, probability: percent, match: entry === top } };
}
