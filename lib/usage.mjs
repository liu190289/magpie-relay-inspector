import { CARD, listAll } from "./config.mjs";
import { DEFAULT_RELAY, isDefaultRelayHost } from "./diagnose.mjs";

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: "error" });
  if (!response.ok) throw new Error(`Magpie 网关返回 HTTP ${response.status}`);
  return response.json();
}

const sum = (rows, key) => rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);

/** Magpie 账本里的 input 不含缓存，这里把四类 token 加成总数。 */
function usageOf(row) {
  const input = (row.input || 0) + (row.cache_read || 0) + (row.cache_write || 0);
  return {
    calls: row.calls || 0,
    errors: row.errors || 0,
    tokens: input + (row.output || 0),
    input,
    output: row.output || 0,
    cacheRead: row.cache_read || 0,
    cost: row.cost || 0,
    unpriced: row.unpriced || 0, // 有几次请求的模型查不到公开价格
    hitRate: !row.calls || !input ? null : Number.isFinite(row.cache_hit_rate) ? row.cache_hit_rate : (row.cache_read || 0) / input,
  };
}

/** 重置以后还没重新读到的窗口，用了多少是未知的，不能当成 0。 */
const windowsOf = (card) => (card.windows || [])
  .filter((w) => Number.isFinite(w.used) && !w.unlimited && !w.notReadSince && !(w.display && !w.used && !w.resetsAt))
  .map((w) => ({ name: w.name, used: Math.min(100, w.used), resetsAt: w.resetsAt || null }));
const tightest = (windows) => windows.filter((w) => w.used !== null).reduce((worst, w) => (!worst || w.used > worst.used ? w : worst), null);
const leftOf = (w) => `${Math.max(0, Math.round(100 - w.used))}%`;

const symbolOf = (currency) => (currency === "CNY" ? "¥" : "$");

/**
 * 费用先用中转站自己的账；读不到就用 Magpie 的账本。basis 记下是哪一种：
 * bill 是中转站的账单，rate 是你在 Magpie 里设的倍率，list 是公开价格。
 */
function settle(row, bill, rated, customCurrency = "") {
  row.basis = rated ? "rate" : "list";
  row.currency = customCurrency || bill?.currency || "USD";
  // 用户自己填的中转站，请求不一定经过 Magpie，数字全部来自中转站，读不到就是不知道。
  if (row.own) {
    row.unknown = !Number.isFinite(bill?.cost);
    row.uncounted = !bill?.tokens;
    count(row, bill?.calls || 0, bill?.tokens || {});
  }
  if (!bill) return;
  row.waiting = Boolean(bill.waiting);
  row.partial = Boolean(bill.partial);
  row.billError = bill.error || "";
  row.limits.push(...(!row.limits.length && bill.windows.length ? [{ who: "", windows: bill.windows }] : []));
  if (!row.balance && Number.isFinite(bill.balance)) row.balance = `${symbolOf(row.currency)}${bill.balance.toFixed(2)}`;
  else if (customCurrency && row.balance && /^[$¥￥]\d/.test(row.balance)) row.balance = `${symbolOf(row.currency)}${row.balance.slice(1)}`;
  if (!row.balance && bill.unlimited) row.balance = "不限额";
  if (bill.pool || bill.poolError) row.pool = { ...(bill.pool || { accounts: 0, usable: 0, windows: [] }), error: bill.poolError || "" };
  if (bill.cost === null) return;
  // 两边数的是同一批请求时，才能拿来算倍率。
  const same = bill.calls !== null && row.calls > 0 && Math.abs(bill.calls - row.calls) <= Math.max(1, row.calls * 0.1);
  row.ratio = same && !rated && !row.unpriced && !row.partial && row.cost > 0 ? bill.cost / row.cost : null;
  row.basis = "bill";
  row.converted = bill.converted;
  row.cost = bill.cost;
  // 费用是这把密钥今天的全部扣费，token 也要用同一本账，否则会出现花了钱却是 0 token。
  if (bill.tokens && !row.own) count(row, bill.calls ?? row.calls, bill.tokens);
}
function count(row, calls, { input = 0, output = 0, cacheRead = 0 }) {
  row.elsewhere = input + output > row.tokens * 1.1;
  Object.assign(row, { calls, input, output, cacheRead, tokens: input + output, hitRate: input ? cacheRead / input : null });
}

/**
 * 用量和额度读 Magpie 已有的结果，费用读中转站自己的账。
 * 账单在后台读：wait 是最多等几毫秒，没等到时 pending 为真，过一会儿再读就有了。
 */
export async function readUsage({ gateway, configDir, billing, pools = {}, currencies = {}, refresh = false, wait = 0 }) {
  const [usage, quotas] = await Promise.all([
    getJson(`${gateway}/v1/magpie/usage?period=today`),
    getJson(`${gateway}/v1/magpie/quotas${refresh ? "" : "?kept=1"}`).catch((error) => ({ data: [], error: error.message })),
  ]);
  const known = new Map(listAll(configDir).map((p) => [p.id, p]));
  const rows = new Map();
  const rowFor = (id, name) => {
    if (!rows.has(id)) {
      const p = known.get(id);
      rows.set(id, { id, name: p?.name || name || id, host: p?.host || "", relay: Boolean(p?.relay), login: Boolean(p && !p.direct), own: Boolean(p?.own), balance: "", brief: "", limits: [], pool: null, ...usageOf({}) });
    }
    return rows.get(id);
  };
  for (const p of known.values()) if (!p.off && p.direct) rowFor(p.id);
  // 经过本插件转发的请求，中转站的账里已经有了，不能再算一遍。
  for (const item of usage.providers || []) if ((item.provider || item.id) !== CARD) Object.assign(rowFor(item.provider || item.id, item.name), usageOf(item));
  for (const card of quotas.data || []) {
    if (!card.provider || card.provider === CARD || known.get(card.provider)?.off) continue;
    const row = rowFor(card.provider, card.name);
    const windows = windowsOf(card);
    row.balance ||= card.balance || "";
    if (windows.length) row.limits.push({ who: card.alias || card.plan || "", windows });
    if (!card.balance && !windows.length && (card.error || card.readError)) row.balanceError = String(card.error || card.readError).slice(0, 200);
  }

  // 对默认中转站 Lyn-Relay（api.lyn-relay.win）自动关联其公开号池与人民币币种（用户手动改过则以用户设置为准）。
  const effectivePools = { ...pools };
  const effectiveCurrencies = { ...currencies };
  for (const row of rows.values()) {
    if (!isDefaultRelayHost(row.host) && !isDefaultRelayHost(row.name)) continue;
    if (!(row.id in effectivePools)) effectivePools[row.id] = DEFAULT_RELAY.poolUrl;
    if (!(row.id in effectiveCurrencies)) effectiveCurrencies[row.id] = DEFAULT_RELAY.currency;
  }

  const asked = { calls: new Map([...rows].map(([id, r]) => [id, r.calls])), costs: new Map([...rows].map(([id, r]) => [id, r.cost])), pools: effectivePools };
  let bills = billing.read({ ...asked, refresh });
  if (bills.pending && wait) {
    let timer;
    await Promise.race([bills.pending, new Promise((resolve) => (timer = setTimeout(resolve, wait)))]);
    clearTimeout(timer);
    bills = billing.read(asked);
  }
  for (const row of rows.values()) {
    settle(row, bills.found.get(row.id), known.get(row.id)?.rated, effectiveCurrencies[row.id] || "");
    const worst = tightest(row.limits.flatMap((l) => l.windows));
    const pool = tightest(row.pool?.windows || []);
    row.brief = row.balance || (worst ? `余${leftOf(worst)}` : pool ? `池余${leftOf(pool)}` : "");
  }

  const list = [...rows.values()].sort((a, b) => Number(b.relay) - Number(a.relay) || b.tokens - a.tokens || a.name.localeCompare(b.name));
  // 订阅账号不按用量收费，它们的费用只是折算，不能加进花掉的钱里。
  const paid = list.filter((r) => !r.login);
  const activePaid = paid.filter((r) => r.cost > 0);
  const paidCurrencies = [...new Set(activePaid.map((r) => r.currency || "USD"))];
  const totalsCurrency = paidCurrencies.length === 1 ? paidCurrencies[0] : "USD";
  const byCurrency = Object.fromEntries(paidCurrencies.map((c) => [c, sum(activePaid.filter((r) => (r.currency || "USD") === c), "cost")]));
  const totals = usageOf({ calls: sum(list, "calls"), errors: sum(list, "errors"), output: sum(list, "output"), cache_read: sum(list, "cacheRead"), input: sum(list, "input") - sum(list, "cacheRead"), cost: sum(paid, "cost") });
  return {
    at: new Date().toISOString(),
    hours: (usage.series || []).map((hour) => ({ label: hour.label, ...usageOf(hour) })),
    rows: list,
    totals: { ...totals, currency: totalsCurrency, byCurrency, hitRate: Number.isFinite(usage.cache_hit_rate) && totals.calls && !list.some((r) => r.elsewhere) ? usage.cache_hit_rate : totals.hitRate, worth: sum(list, "cost") - totals.cost, guessed: paid.some(guessed), partial: paid.some((r) => r.partial) },
    pending: Boolean(bills.pending),
    ...(quotas.error ? { quotaError: quotas.error } : {}),
  };
}

/** 中转站的账没读到、又没有设过倍率，费用是按公开价格估的；订阅账号的是折算的。 */
export const guessed = (row) => (row.relay || row.login) && row.basis === "list" && row.cost > 0;

/** 没有在 Magpie 里手动挑过模型的供应商，要从网关的列表里拿模型名。返回 { 供应商 id: [模型] }。 */
export async function readModels({ gateway }) {
  const { data = [] } = await getJson(`${gateway}/v1/models`);
  const models = {};
  for (const { id } of data) {
    const slash = String(id).indexOf("/");
    if (slash > 0) (models[id.slice(0, slash)] ??= []).push(id.slice(slash + 1));
  }
  return models;
}
