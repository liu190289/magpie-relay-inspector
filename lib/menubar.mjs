// Magpie 官方的菜单栏接口：插件用 auth.usage 返回一张用量卡片，用户在设置里勾选后，
// Magpie 把卡片的 balance 按 " · " 拆成几行画到菜单栏上，每行最多 10 个字。
// 卡片的 windows 是展开以后的圆环，每个环是一个限额，下面写着什么时候重置。
import { readRelayModels, tryRelay } from "./billing.mjs";
import { CARD as PROVIDER, filledRelay, hasFilledRelay, listProviders, relayOrigin, sourceOf } from "./config.mjs";
import { DEFAULT_RELAY } from "./diagnose.mjs";
import { guessed, readUsage } from "./usage.mjs";

const ROW_MAX = 10;

const count = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));
const money = (n, currency = "USD") => `${currency === "CNY" ? "¥" : "$"}${n.toFixed(n > 0 && n < 1 ? 3 : 2)}`;
const percent = (n) => (n === null ? "—" : `${Math.round(n * 100)}%`);
const row = (text) => text.replace(/\s*·\s*/g, " ").trim().slice(0, ROW_MAX);

/** source："" 自动选今天用得最多的中转站，"total" 是合计，其余是供应商 id。官方渠道和订阅账号不会被自动选中。 */
export function pickSource(usage, source) {
  if (source === "total") return { name: "全部合计", brief: "", ...usage.totals };
  const chosen = source && usage.rows.find((r) => r.id === source);
  if (chosen) return chosen;
  const busiest = (rows) => rows.reduce((best, r) => (!best || r.tokens > best.tokens ? r : best), null);
  return busiest(usage.rows.filter((r) => r.relay));
}

export function toCard(usage, source) {
  const from = pickSource(usage, source);
  if (!from) return { error: "还没有中转站。在这里添加另一个账号，填上中转站的地址和密钥。", balance: "", windows: [] };
  if (from.own && from.unknown && !from.balance && from.billError) return { error: `没有读到 ${from.name} 的数据：${from.billError}`, balance: "", windows: [] };
  const rough = from.guessed ?? guessed(from);
  const sym = from.currency === "CNY" ? "¥" : "$";
  const parts = [...(from.brief ? [from.brief] : []), from.unknown ? `${sym}—` : `${rough ? "≈" : ""}${money(from.cost, from.currency)}`, from.uncounted ? "Σ—" : `Σ${count(from.tokens)}`, `缓存${percent(from.hitRate)}`];
  return { kind: "balance", plan: from.name, balance: parts.map(row).join(" · "), windows: ringsOf(from) };
}

/**
 * 号池在前，自己的限额在后。
 * 可用账号 ≤ 6 个时逐号独立展示（如 Claude 01 · 5 小时 / 7 天）；账号更多时合并显示号池平均值。
 * 标上 aside 和 model，Magpie 就只在展开时显示它们，菜单栏上仍然是上面那几个数。
 */
const MAX_PER_ACCOUNT = 6;
function ringsOf({ limits = [], pool }) {
  const own = { aside: true, model: PROVIDER };
  const ring = ({ name, used, resetsAt }) => ({ name, used, resetsAt, ...own });
  // 只知道什么时候重置、不知道用了多少的，写成一行文字，不画圆环，免得看起来像还剩 100%。
  const text = ({ name, resetsAt }, whose) => ({ name: `${whose} · ${name}`, display: `${clock(resetsAt)} 重置`, ...own });
  const items = Array.isArray(pool?.items) && pool.items.length > 0 && pool.items.length <= MAX_PER_ACCOUNT ? pool.items : null;
  const poolRings = items
    ? items.flatMap((acc) => (acc.windows || []).map((w) => (w.used === null ? text(w, acc.label) : { ...ring(w), pool: acc.label })))
    : (pool?.windows || []).map((w) => (w.used === null ? text(w, w.platform || "号池") : { ...ring(w), pool: w.platform || "号池" }));
  return [
    ...poolRings,
    ...(limits[0]?.windows || []).map(ring),
  ];
}
const clock = (iso) => new Date(iso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });

const PACKAGES = { anthropic: "@ai-sdk/anthropic", chat: "@ai-sdk/openai-compatible" };

/** 填了地址和密钥的账号，模型来自那个中转站；占位的账号没有自己的密钥，不提供模型。 */
async function modelsOf(auth, configDir) {
  const relay = filledRelay(auth);
  if (relay) {
    const models = await readRelayModels(relay.origin, relay.key);
    return Object.fromEntries(models.map(({ id, name, api }) => [id, { id, name, api: { id, url: `${relay.origin}/v1`, npm: PACKAGES[api] } }]));
  }
  const names = listProviders(configDir).filter((p) => p.relay && !p.off).map((p) => `“${p.name}”`).join("、");
  // 这两个标记是 Magpie 的约定：没有新列表，以及为什么。
  return { [Symbol.for("magpie.fellBack")]: true, [Symbol.for("magpie.fellBackWhy")]: names ? `这个账号只看用量，模型在供应商${names}里` : "还没有中转站，先在上面填好地址和密钥" };
}

/**
 * 交给 magpie 的钩子。
 * passthrough 让 Magpie 把请求原样转发，不改内容和请求头。有的中转站只收 Claude Code 的请求，改过就不认了。
 */
export function menuBarHooks({ options, settings, billing }) {
  return {
    config: async (config) => {
      config.provider ??= {};
      config.provider[PROVIDER] ??= { name: "中转站用量", npm: PACKAGES.anthropic, api: options.gateway, passthrough: true, models: {} };
    },
    provider: { id: PROVIDER, models: async (_, { auth } = {}) => modelsOf(auth, options.configDir) },
    auth: {
      provider: PROVIDER,
      methods: [
        { type: "api", label: `Lyn-Relay (${DEFAULT_RELAY.host})`, labels: { zh: "Lyn-Relay（默认中转，填密钥即用）" }, prompts: [KEY_PROMPT], authorize: ({ apiKey } = {}) => signIn({ baseUrl: DEFAULT_RELAY.origin, apiKey }) },
        { type: "api", label: "Relay address and key", labels: { zh: "填写其他中转站的地址和密钥" }, prompts: PROMPTS, authorize: signIn },
        { type: "api", keyless: true, label: "Relays already in Magpie", labels: { zh: "用已经加进 Magpie 的中转站（不用再填）" }, authorize: async () => ({ type: "success", ...LOGIN }) },
      ],
      // 填了中转站以后，原来那条占位的记录就用不着了，直接换掉。
      same: (now, was) => (filledRelay(now) && was?.key === LOGIN.key ? true : undefined),
      loader: async (getAuth) => {
        const relay = filledRelay(await getAuth());
        return relay ? { apiKey: relay.key, baseURL: `${relay.origin}/v1` } : {};
      },
      usage: async (getAuth) => {
        try {
          const { menuBar, pools, currencies } = settings();
          const source = sourceOf(options.configDir, await getAuth?.()) || menuBar || "";
          return toCard(await readUsage({ ...options, billing, pools, currencies, wait: 8000 }), source);
        } catch (error) {
          return { error: `读取用量失败：${error.message}`, windows: [] };
        }
      },
    },
  };
}

const keyProblem = (value) => (!String(value ?? "").trim() ? "请填写密钥" : /[^\x21-\x7e]/.test(value.trim()) ? "密钥含有空格或非英文字符" : undefined);
const KEY_PROMPT = { type: "password", key: "apiKey", message: "Key", messages: { zh: "密钥" }, placeholder: "sk-…", validate: keyProblem };
const PROMPTS = [
  { type: "text", key: "baseUrl", message: "Relay address", messages: { zh: "中转站地址" }, placeholder: DEFAULT_RELAY.origin, validate: (value) => (relayOrigin(value) ? undefined : `请填写中转站的网址，比如 ${DEFAULT_RELAY.origin}`) },
  KEY_PROMPT,
];

/** 密钥由 Magpie 保存。email 是账号显示的名字。 */
export async function signIn({ baseUrl, apiKey } = {}) {
  const origin = relayOrigin(baseUrl);
  const error = origin ? keyProblem(apiKey) : "请填写中转站的网址，比如 https://api.example.com";
  if (error) return { type: "failed", error };
  try {
    await tryRelay(origin, apiKey.trim());
    return { type: "success", key: apiKey.trim(), metadata: { email: new URL(origin).host, baseUrl: origin } };
  } catch (problem) {
    return { type: "failed", error: problem.message };
  }
}

// magpie 要有一条登录记录才会显示卡片。这不是真密钥，只是占位。
// email 是卡片上显示的名字。菜单栏的勾选认这个名字，所以它不能跟着中转站变。
const LOGIN = { key: "local-usage-card", metadata: { email: "今日用量" } };
/** 已经填过中转站时，登录记录里是真密钥，不能用占位的盖掉。 */
export const enableCard = async (client, configDir) => hasFilledRelay(configDir) || client.auth.set({ path: { id: PROVIDER }, body: { type: "api", ...LOGIN } });
