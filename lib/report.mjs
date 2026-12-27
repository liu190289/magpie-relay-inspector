export const LEVEL_NAMES = { ok: "正常", unknown: "无法判断", suspicious: "可疑", abnormal: "异常" };

const block = (value) => {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}\n${text}\n${fence}`;
};

export function toMarkdown(job) {
  const lines = [
    `# 中转站检测报告：${LEVEL_NAMES[job.level] || "未完成"}`,
    "",
    `- 中转站：${job.target.name}（${job.target.host}）`,
    `- 模型：${job.target.model}`,
    `- 接口：${job.target.api}`,
    `- 调用方式：${job.target.via === "agent" ? "Claude Code 官方 agent" : "直连 API"}`,
    `- 时间：${job.createdAt}`,
    `- 请求数：${job.requests}`,
    "",
    "单次检测只是线索，不能证明中转站造假。下结论前请多测几次。",
  ];
  for (const check of job.checks) {
    lines.push("", `## ${check.name}：${check.result ? LEVEL_NAMES[check.result.level] : "未完成"}`, "", check.result?.summary || "没有运行。");
    for (const item of check.result?.findings || []) {
      lines.push("", `### ${item.title}：${LEVEL_NAMES[item.level]}`, "", item.detail);
      if (item.evidence !== undefined) lines.push("", block(item.evidence));
    }
  }
  return `${lines.join("\n")}\n`;
}
