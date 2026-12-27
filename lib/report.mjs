export const LEVEL_NAMES = { ok: "正常", unknown: "无法判断", suspicious: "可疑", abnormal: "异常" };

const block = (value) => {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}\n${text}\n${fence}`;
};

const fmtSec = (ms) => (ms == null ? "—" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} 秒`);
const fmtNum = (n) => (n == null ? "—" : Number(n).toLocaleString("en-US"));
const fmtUsd = (n) => (n == null ? "—" : `约 $${Number(n).toFixed(n > 0 && n < 0.01 ? 4 : n < 1 ? 3 : 2)}`);

export function toMarkdown(job) {
  const perfParts = [];
  if (job.perf?.avgTtftMs != null) perfParts.push(`平均首字 ${fmtSec(job.perf.avgTtftMs)}`);
  if (job.perf?.avgTps != null) perfParts.push(`平均生成 ${job.perf.avgTps} tok/s`);
  if (job.perf?.avgMs != null) perfParts.push(`平均单次 ${fmtSec(job.perf.avgMs)}`);
  const usageLine = job.usage
    ? `输入 ${fmtNum(job.usage.input)}（缓存读 ${fmtNum(job.usage.cacheRead)} / 写 ${fmtNum(job.usage.cacheWrite)}）· 输出 ${fmtNum(job.usage.output)} token · 按官价估算 ${fmtUsd(job.usage.estUsd)}`
    : null;
  const lines = [
    `# 中转站检测报告：${LEVEL_NAMES[job.level] || "未完成"}`,
    "",
    `- 中转站：${job.target.name}（${job.target.host}）`,
    `- 模型：${job.target.model}`,
    `- 接口：${job.target.api}`,
    `- 调用方式：${job.target.via === "agent" ? "Claude Code 官方 agent" : "直连 API"}`,
    `- 检测模式：${job.mode === "quick" ? "快速体检" : "完整检测"}`,
    `- 时间：${job.createdAt}`,
    `- 请求数：${job.requests}`,
    ...(perfParts.length ? [`- 速度性能：${perfParts.join(" · ")}`] : []),
    ...(usageLine ? [`- 本次消耗：${usageLine}`] : []),
    "",
    "单次检测只是线索，不能证明中转站造假。下结论前请多测几次。",
  ];
  for (const check of job.checks) {
    lines.push("", `## ${check.name}：${check.result ? LEVEL_NAMES[check.result.level] : "未完成"}`, "", check.result?.summary || "没有运行。");
    if (check.result?.diagnosis) {
      const d = check.result.diagnosis;
      lines.push("", `> 诊断翻译：**${d.title}** — ${d.advice}${d.actionUrl ? `（${d.actionLabel || "链接"}：${d.actionUrl}）` : ""}`);
    }
    for (const item of check.result?.findings || []) {
      lines.push("", `### ${item.title}：${LEVEL_NAMES[item.level]}`, "", item.detail);
      if (item.evidence !== undefined) lines.push("", block(item.evidence));
    }
  }
  return `${lines.join("\n")}\n`;
}

function checkBrief(job, id) {
  const c = (job.checks || []).find((x) => x.id === id);
  if (!c?.result) return "未测";
  const lv = LEVEL_NAMES[c.result.level] || "—";
  const { viz, stats } = c.result;
  if (id === "injection" && viz) return `${lv}（多出 ${fmtNum(viz.hidden)} token）`;
  if (id === "fingerprint" && stats?.rounds) return `${lv}（签名 ${stats.verified}/${stats.rounds}${stats.top ? `，像 ${stats.top}` : ""}）`;
  if (id === "fingerprint" && stats?.top) return `${lv}（像 ${stats.top} ${stats.probability}%）`;
  if (id === "ability" && stats?.total) return `${lv}（${stats.share != null ? `思考 ${stats.share}%，` : ""}答对 ${stats.passed}/${stats.total}）`;
  if (id === "cache" && stats) return `${lv}（命中 ${stats.hits}/${stats.repeats}，平均 ${stats.hitRate}%）`;
  return lv;
}

export function toCompareMarkdown(a, b) {
  const esc = (s) => String(s ?? "—").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const titleA = `${a.target.name} (${a.target.model})`;
  const titleB = `${b.target.name} (${b.target.model})`;
  const rows = [
    ["综合结论", LEVEL_NAMES[a.level] || "—", LEVEL_NAMES[b.level] || "—"],
    ["调用方式", `${a.target.via === "agent" ? "Claude Code" : "直连"} (${a.target.api})`, `${b.target.via === "agent" ? "Claude Code" : "直连"} (${b.target.api})`],
    ["检测模式", a.mode === "quick" ? "快速体检" : "完整检测", b.mode === "quick" ? "快速体检" : "完整检测"],
    ["检测时间", a.createdAt, b.createdAt],
    ["提示词注入", checkBrief(a, "injection"), checkBrief(b, "injection")],
    ["模型真伪", checkBrief(a, "fingerprint"), checkBrief(b, "fingerprint")],
    ["模型智商", checkBrief(a, "ability"), checkBrief(b, "ability")],
    ["缓存读取", checkBrief(a, "cache"), checkBrief(b, "cache")],
    ["平均首字延迟 (TTFT)", fmtSec(a.perf?.avgTtftMs), fmtSec(b.perf?.avgTtftMs)],
    ["平均生成速度 (TPS)", a.perf?.avgTps != null ? `${a.perf.avgTps} tok/s` : "—", b.perf?.avgTps != null ? `${b.perf.avgTps} tok/s` : "—"],
    ["平均单次耗时", fmtSec(a.perf?.avgMs), fmtSec(b.perf?.avgMs)],
    ["本次消耗 (估算官价)", a.usage ? `${fmtNum(a.usage.total)} tok (${fmtUsd(a.usage.estUsd)})` : "—", b.usage ? `${fmtNum(b.usage.total)} tok (${fmtUsd(b.usage.estUsd)})` : "—"],
  ];
  return [
    `# 中转站横向对比：${a.target.name} vs ${b.target.name}`,
    "",
    `| 维度 | ${esc(titleA)} | ${esc(titleB)} |`,
    "| --- | --- | --- |",
    ...rows.map(([k, va, vb]) => `| ${k} | ${esc(va)} | ${esc(vb)} |`),
    "",
    "> 由 Magpie 中转站检测插件生成。单次检测结果仅供参考，建议结合多次检测判断。",
    "",
  ].join("\n");
}
