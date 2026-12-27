// 型号的名字，以及官方文档写明的几条规则（2026 年 12 月）。

/** claude-opus-5-6-20261101、anthropic/claude-opus-5.6 → claude-opus-5-6 */
export function canonical(model) {
  return String(model).toLowerCase().split("/").pop().replace(/\[.*?\]|:.*$/g, "").replace(/[._\s]+/g, "-").replace(/-(20\d{6}|\d{4}-\d{2}-\d{2}|latest|preview|thinking|high|medium|low)(?=-|$)/g, "").replace(/-+$/, "").replace(/^.*(claude-.*?)(-v\d+|-xhigh|-max)?$/, "$1");
}

const FAMILIES = [["claude", /claude|opus|sonnet|haiku|fable/], ["gpt", /gpt|codex|chatgpt|^o\d/], ["gemini", /gemini/], ["grok", /grok/], ["qwen", /qwen|qwq/], ["deepseek", /deepseek/], ["glm", /glm|zhipu|chatglm/], ["kimi", /kimi|moonshot/], ["minimax", /minimax|abab/], ["llama", /llama/], ["mistral", /mistral|mixtral|codestral/], ["doubao", /doubao|seed/], ["mimo", /mimo/]];
export const familyOf = (name) => FAMILIES.find(([, pattern]) => pattern.test(String(name).toLowerCase()))?.[0] || null;

/** claude-opus-5-6 → Opus 5.6 */
export const nice = (model) => canonical(model).replace(/^claude-([a-z])([a-z]+)-(\d+)(?:-(\d+))?$/, (_, first, rest, major, minor) => `${first.toUpperCase()}${rest} ${major}${minor ? `.${minor}` : ""}`);

/** 4.5 和更早的型号没有自动思考：要给固定的思考额度，也不认识思考强度。 */
export const isLegacy = (model) => /^claude-(3-|[a-z]+-4(-[0-5])?$)/.test(canonical(model));

/**
 * 每个型号写的思考，只有一部分型号读得了；读不了的，官方会悄悄丢掉，也不计费。
 * 这里给每个型号配一个读不了它的型号。换成那个型号后如果读到了，思考就不是原来那个型号写的。
 * 配的都读得了更便宜的型号，这样拿便宜型号冒充时才看得出来。
 * Fable 5.2、Opus 5.6、Sonnet 5.6、Sonnet 5.5 这四对用官方账号实测过，其余只有文档依据。
 */
export const STRANGER = {
  "claude-fable-5-2": "claude-sonnet-5-6",
  "claude-fable-5-1": "claude-opus-5-6",
  "claude-fable-5": "claude-opus-5-6",
  "claude-opus-5-6": "claude-sonnet-5-6",
  "claude-opus-5-5": "claude-sonnet-5-5",
  "claude-opus-5": "claude-sonnet-5-5",
  "claude-sonnet-5-6": "claude-opus-5-5",
  "claude-sonnet-5-5": "claude-haiku-5-5",
};

/**
 * 在 xhigh 强度下要求关掉思考，新型号的官方会直接拒绝，更早的型号照收。
 * 拒绝的说法有三种，每个型号固定用一种，所以从报错还能看出背后是哪一类型号。
 * Fable 5.2、Opus 5.6、Opus 5.5、Sonnet 5.6、Sonnet 5.5、Haiku 5.5 用官方账号实测过，其余只有文档依据。
 */
const REFUSALS = [
  { who: /^claude-(fable-5|mythos-5|opus-5-[56]|sonnet-5-6)/, says: /thinking\.type\.disabled/, whose: "Opus 5.6 这一类型号的" },
  { who: /^claude-sonnet-5-5/, says: /between_tools/, whose: "Sonnet 5.5 的" },
  { who: /^claude-(haiku-5-5|opus-5(?!-\d))/, says: /effort.{0,16}xhigh.{0,60}thinking is disabled/i, whose: "Haiku 5.5 或 Opus 5 的" },
];
/** 这个型号会用哪种说法拒绝；照收的型号没有。 */
export const refusalOf = (model) => REFUSALS.find(({ who }) => who.test(canonical(model)));
/** 报错用的是哪种说法；都不像就没有。 */
export const refusalIn = (text) => REFUSALS.find(({ says }) => says.test(text));
