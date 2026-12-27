// 模型真伪：签名能证明背后是不是官方 Claude，数字样本能看出更像哪个型号，两样互相补充。
import { isFatal } from "../client.mjs";
import { finding, worst } from "../verdict.mjs";
import * as numbers from "./fingerprint.mjs";
import * as signature from "./signature.mjs";

export const labels = [...numbers.labels, ...signature.labels];
/** 不是 Claude，或者接口不带签名时，只采集数字样本。 */
export const basic = numbers.labels.length;
export const plan = (target, opts) => basic + (signature.applies(target) ? signature.count(target, opts) : 0);

function decide(proof, look) {
  if (proof.level === "unknown") return look.level;
  if (proof.level !== "ok") return worst([proof.level, look.level]);
  if (look.level === "abnormal") return "suspicious"; // 签名是真的，数字却像别家的模型，可能是混着用
  if (look.level === "unknown") return proof.exact || look.stats?.match ? "ok" : "unknown";
  return look.level;
}

export async function run(ctx) {
  const { target, expect = () => {} } = ctx;
  if (!signature.applies(target)) {
    const look = await numbers.run(ctx);
    if (!/claude/i.test(target.model)) return look;
    return { ...look, findings: [...look.findings, finding("unknown", "官方签名", "这种接口不带签名，没法证明是不是官方 Claude。中转站有 Anthropic Messages 接口的话，换成它再测一次。")] };
  }
  const seen = [];
  const look = await numbers.run({ ...ctx, seen }).catch((error) => {
    if (isFatal(error)) throw error;
    return { level: "unknown", summary: `没有测成：${error.message}`, findings: [finding("unknown", "数字样本", error.message)], viz: null };
  });
  const proof = await signature.run({ ...ctx, seen, expect: (n) => expect(basic + n) });
  const level = decide(proof, look);
  const split = proof.level === "ok" && ["abnormal", "suspicious"].includes(look.level);
  return {
    level,
    short: split ? `签名是真的，数字却更像 ${look.stats.top}` : proof.level === "ok" && level === "unknown" ? "是官方 Claude，但看不准型号" : proof.short,
    summary: `${proof.summary}${split ? "不过" : ""}数字样本${look.summary}${split ? "可能有一部分请求换了模型。" : ""}`,
    findings: [...proof.findings, ...look.findings],
    viz: { ...look.viz, signatures: proof.viz },
    stats: { ...look.stats, ...proof.stats },
  };
}
