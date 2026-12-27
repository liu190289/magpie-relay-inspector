// 四档结论。unknown 不等于 ok：测不出来就说测不出来。
export const LEVELS = ["ok", "unknown", "suspicious", "abnormal"];

export const worst = (levels) => {
  const known = levels.filter(Boolean);
  for (const level of ["abnormal", "suspicious", "unknown", "ok"]) if (known.includes(level)) return level;
  return "unknown";
};

export const finding = (level, title, detail, evidence) => ({ level, title, detail, ...(evidence === undefined ? {} : { evidence }) });
/** 给请求记录补上结论，页面据此给每根竖线上色。单独调用检测器时没有记录，就什么也不做。 */
export const tag = (reply, level, note) => {
  if (reply?.entry) Object.assign(reply.entry, { level, note });
};
export const clip = (text, max = 1500) => (text.length > max ? `${text.slice(0, max)}…（共 ${text.length} 字）` : text);
