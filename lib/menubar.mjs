// Magpie 官方的菜单栏接口：插件用 auth.usage 返回一张用量卡片，用户在设置里勾选后，
// Magpie 把卡片的 balance 按 " · " 拆成几行画到菜单栏上，每行最多 10 个字。
// 卡片的 windows 是展开以后的圆环，每个环是一个限额，下面写着什么时候重置。
import { guessed, readUsage } from "./usage.mjs";

export const PROVIDER = "relay-usage";
const ROW_MAX = 10;

const count = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));
const money = (n) => `$${n.toFixed(n > 0 && n < 1 ? 3 : 2)}`;
const percent = (n) => (n === null ? "—" : `${Math.round(n * 100)}%`);
const row = (text) => text.replace(/\s*·\s*/g, " ").trim().slice(0, ROW_MAX);

/** source："" 自动选今天用得最多的中转站，"total" 是合计，其余是供应商 id。 */
export function pickSource(usage, source) {
  if (source === "total") return { name: "全部合计", brief: "", ...usage.totals };
  const chosen = source && usage.rows.find((r) => r.id === source);
  if (chosen) return chosen;
  const busiest = (rows) => rows.reduce((best, r) => (!best || r.tokens > best.tokens ? r : best), null);
  return busiest(usage.rows.filter((r) => r.relay)) || busiest(usage.rows) || { name: "全部合计", brief: "", ...usage.totals };
}

export function toCard(usage, source) {
  const from = pickSource(usage, source);
  const rough = from.guessed ?? guessed(from);
  const parts = [...(from.brief ? [from.brief] : []), `${rough ? "≈" : ""}${money(from.cost)}`, `Σ${count(from.tokens)}`, `缓存${percent(from.hitRate)}`];
  return { kind: "balance", plan: from.name, balance: parts.map(row).join(" · "), windows: ringsOf(from) };
}

/**
 * 号池在前，自己的限额在后。
 * 标上 aside 和 model，Magpie 就只在展开时显示它们，菜单栏上仍然是上面那几个数。
 */
function ringsOf({ limits = [], pool }) {
  const own = { aside: true, model: PROVIDER };
  const ring = ({ name, used, resetsAt }) => ({ name, used, resetsAt, ...own });
  // 只知道什么时候重置、不知道用了多少的，写成一行文字，不画圆环，免得看起来像还剩 100%。
  const text = ({ name, resetsAt }, whose) => ({ name: `${whose} · ${name}`, display: `${clock(resetsAt)} 重置`, ...own });
  return [
    ...(pool?.windows || []).map((w) => (w.used === null ? text(w, w.platform || "号池") : { ...ring(w), pool: w.platform || "号池" })),
    ...(limits[0]?.windows || []).map(ring),
  ];
}
const clock = (iso) => new Date(iso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });

/** 交给 magpie 的钩子。这个供应商没有模型，只用来显示用量，不会参与路由。 */
export function menuBarHooks({ options, settings, billing }) {
  return {
    config: async (config) => {
      config.provider ??= {};
      config.provider[PROVIDER] ??= { name: "中转站用量", npm: "@ai-sdk/openai-compatible", api: options.gateway, models: {} };
    },
    auth: {
      provider: PROVIDER,
      single: true,
      methods: [{ type: "api", keyless: true, label: "Show relay usage", labels: { zh: "显示中转站用量（不需要密钥）" }, authorize: async () => ({ type: "success", ...LOGIN }) }],
      loader: async () => ({}),
      usage: async () => {
        try {
          const { menuBar, pools } = settings();
          return toCard(await readUsage({ ...options, billing, pools, wait: 8000 }), menuBar || "");
        } catch (error) {
          return { error: `读取用量失败：${error.message}`, windows: [] };
        }
      },
    },
  };
}

// magpie 要有一条登录记录才会显示卡片。这不是真密钥，只是占位。
// email 是卡片上显示的名字。菜单栏的勾选认这个名字，所以它不能跟着中转站变。
const LOGIN = { key: "local-usage-card", metadata: { email: "今日用量" } };
export const enableCard = (client) => client.auth.set({ path: { id: PROVIDER }, body: { type: "api", ...LOGIN } });
