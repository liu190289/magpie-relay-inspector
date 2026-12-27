// 读中转站自己的账：今天实际扣了多少、号池还剩多少、什么时候重置。
// 密钥只发给它所属的中转站，不写进网址，不跟随跳转，也不会出现在保存的文件里。
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { billTargets } from "./config.mjs";

const MINUTE = 60_000;
const BUSY = 2 * MINUTE; // 有新请求时，隔多久重读
const QUIET = 20 * MINUTE; // 没有新请求时
const OUTSIDE = 3 * MINUTE; // 请求不经过 Magpie、不知道有没有新请求时
const RETRY = 5 * MINUTE; // 没读到时
const UNKNOWN = 6 * 60 * MINUTE; // 认不出是哪种中转站时
const BODY_LIMIT = 8 * 1024 * 1024;
const MOST_KEYS = 20;

const amount = (value) => {
  const n = typeof value === "string" && value.trim() ? Number(value) : value;
  return Number.isFinite(n) && n >= 0 && n < 1e9 ? n : null;
};
const iso = (value) => {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
};
const dayOf = (date) => `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
const failure = (message, status = 0) => Object.assign(new Error(message), { status });

async function askJson(url, { key, body, redirect = "manual", timeout = 10_000 } = {}) {
  let status = 0;
  const chunks = [];
  try {
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      redirect,
      signal: AbortSignal.timeout(timeout),
      headers: { accept: "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body: body && JSON.stringify(body),
    });
    status = response.status;
    if (response.ok) {
      let size = 0;
      for await (const chunk of response.body ?? []) {
        if ((size += chunk.length) > BODY_LIMIT) throw failure("回复太大", status);
        chunks.push(chunk);
      }
    } else await response.body?.cancel();
  } catch (error) {
    if (error.status) throw error;
    throw failure(error.name === "TimeoutError" ? "没有及时回复" : "连不上");
  }
  if (status < 200 || status > 299) throw failure(`返回 HTTP ${status}`, status);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw failure("返回的不是账单", status);
  }
}

/** 很多中转站都照 OpenAI 的格式给余额。scale 把站点显示的单位折回美元额度。 */
async function readCredit({ origin, scale = 1 }, key) {
  const [plan, spent] = await Promise.all([askJson(`${origin}/dashboard/billing/subscription`, { key }), askJson(`${origin}/dashboard/billing/usage`, { key })]);
  const limit = amount(plan?.hard_limit_usd);
  const used = amount(spent?.total_usage);
  if (limit === null || used === null) throw failure("返回的不是余额", 200);
  return limit >= 1e8 ? { unlimited: true } : { balance: Math.max(0, limit - used / 100) * scale };
}

/** 三种常见的中转站程序，各有一个能认出来的地方；都不是的，再看能不能读到余额。 */
async function identify(origins, key) {
  let trouble = null;
  const ask = (url, options) => askJson(url, options).catch((error) => {
    // 一时连不上或太忙，不能当成“不是这种中转站”。
    if (!error.status || error.status === 429 || error.status >= 500) trouble = error;
    return null;
  });
  for (const origin of origins) {
    const [status, usage, health] = await Promise.all([ask(`${origin}/api/status`), ask(`${origin}/v1/usage`, { key }), askJson(`${origin}/health`).catch(() => null)]);
    const unit = amount(status?.data?.quota_per_unit);
    if (unit) {
      const { quota_display_type: shown, display_in_currency: money, usd_exchange_rate: rate } = status.data;
      const scale = shown === "TOKENS" || (!shown && money === false) ? 1 / unit : shown === "CNY" && amount(rate) ? 1 / amount(rate) : 1;
      return { kind: "new-api", origin, unit, scale };
    }
    if (health?.service === "claude-relay-service") return { kind: "crs", origin };
    if (amount(usage?.usage?.today?.actual_cost) !== null) return { kind: "sub2api", origin };
    if (await readCredit({ origin }, key).catch(() => null)) return { kind: "credit", origin };
  }
  if (trouble) throw trouble;
  return { kind: "" };
}

/** 密钥自己的额度和账户余额，哪个少就只能用到哪个。密钥不限额时看账户余额。 */
async function newApiBalance(relay, key) {
  const own = (await askJson(`${relay.origin}/api/usage/token/`, { key }).catch(() => null))?.data;
  const wallet = Number.isFinite(own?.user_quota?.total_available) ? own.user_quota.total_available : Infinity;
  const left = own && !own.unlimited_quota && Number.isFinite(own.total_available) ? own.total_available : Infinity;
  const least = Math.min(wallet, left);
  return least < Infinity ? { balance: Math.max(0, least) / relay.unit } : readCredit(relay, key).catch(() => (own?.unlimited_quota ? { unlimited: true } : {}));
}

/** Claude 格式的日志，输入里不含缓存；别的格式已经含了。 */
function tokensOf(log) {
  let other = {};
  try {
    other = JSON.parse(log?.other || "{}") || {};
  } catch {}
  const [input, output, cacheRead] = [log?.prompt_tokens, log?.completion_tokens, other.cache_tokens].map((n) => amount(n) || 0);
  const apart = other.claude === true || other.usage_semantic === "anthropic";
  return { input: apart ? input + cacheRead + (amount(other.cache_write_tokens) ?? amount(other.cache_creation_tokens) ?? 0) : Math.max(input, cacheRead), output, cacheRead };
}
const TALLY = ["cost", "calls", "input", "output", "cacheRead"];
const NOTHING = Object.fromEntries(TALLY.map((name) => [name, 0]));

async function readNewApi(relay, key, times) {
  const [logs, credit] = await Promise.allSettled([readNewApiLogs(relay, key, times), newApiBalance(relay, key)]);
  const left = credit.value || {};
  if (logs.status === "fulfilled") return { ...logs.value, ...left };
  // 有的站点关掉了日志查询，只剩余额能看。
  if (left.balance === undefined && !left.unlimited) throw logs.reason;
  return { cost: null, ...left };
}

/** new-api 只给最近的若干条日志。记住上次读到哪一秒，用得多的日子也能接着加。 */
async function readNewApiLogs({ origin, unit }, key, { start, kept: before }) {
  const kept = before?.input === undefined ? null : before;
  const reply = await askJson(`${origin}/api/log/token`, { key });
  if (!Array.isArray(reply?.data)) throw failure("返回的不是账单", 200);
  const all = reply.data.map((log) => ({ at: Number(log?.created_at) || 0, type: log?.type, spent: (amount(log?.quota) || 0) / unit, ...tokensOf(log) }));
  const [oldest, last] = all.reduce(([low, high], { at }) => [Math.min(low, at), Math.max(high, at)], [Infinity, 0]);
  const today = all.filter((log) => log.at * 1000 >= start);
  // 条数是整百，而且最旧的一条还在今天，说明更早的被截掉了。
  const cut = all.length >= 100 && all.length % 100 === 0 && today.length === all.length;
  const joined = cut && kept?.last > oldest;
  const add = (base, logs) => logs.reduce((sum, { type, spent, input, output, cacheRead }) => (type === 2 ? { cost: sum.cost + spent, calls: sum.calls + 1, input: sum.input + input, output: sum.output + output, cacheRead: sum.cacheRead + cacheRead } : type === 6 ? { ...sum, cost: sum.cost - spent } : sum), base);
  const base = joined ? kept.before : cut && kept?.last ? Object.fromEntries(TALLY.map((name) => [name, kept[name]])) : NOTHING;
  // 上次读的时候最后一秒可能还没记完，所以从那一秒开始重新加。
  const fresh = joined ? today.filter((log) => log.at >= kept.last) : today;
  return { ...add(base, fresh), partial: cut && (!joined || kept.partial), last, before: add(base, fresh.filter((log) => log.at < last)) };
}

async function readSub2api({ origin }, key) {
  const reply = await askJson(`${origin}/v1/usage`, { key });
  const today = reply?.usage?.today;
  const cost = amount(today?.actual_cost);
  if (cost === null) throw failure("返回的不是账单", 200);
  const [input, output, cacheRead, cacheWrite] = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens"].map((name) => amount(today[name]));
  const plan = reply.subscription || {};
  const share = (used, limit) => (amount(limit) > 0 && amount(used) !== null ? Math.min(100, (amount(used) / amount(limit)) * 100) : null);
  const windows = Array.isArray(reply.rate_limits)
    ? reply.rate_limits.map((w) => ({ name: SUB2API_SPANS[w?.window], used: share(w?.used, w?.limit), resetsAt: iso(w?.reset_at) }))
    : [["1 day", "daily"], ["7 days", "weekly"], ["30 days", "monthly"]].map(([name, span]) => ({ name, used: share(plan[`${span}_usage_usd`], plan[`${span}_limit_usd`]), resetsAt: null }));
  const unit = String(reply.unit || reply.currency || "").trim();
  const currency = /^(cny|rmb|¥|￥)$/i.test(unit) ? "CNY" : "USD";
  return {
    cost,
    currency,
    calls: amount(today.requests),
    ...(input === null || output === null ? {} : { input: input + (cacheRead || 0) + (cacheWrite || 0), output, cacheRead: cacheRead || 0 }),
    ...(reply.remaining === -1 ? { unlimited: true } : { balance: amount(reply.remaining) }),
    windows: windows.filter((w) => w.name && w.used !== null),
  };
}
const SUB2API_SPANS = { "5h": "5 hours", "1d": "1 day", "7d": "7 days" };

/** 密钥今天在每个模型上的用量，加起来。 */
async function crsTokens({ origin }, key) {
  const models = (await askJson(`${origin}/apiStats/api/user-model-stats`, { body: { apiKey: key, period: "daily" } }))?.data;
  if (!Array.isArray(models)) return {};
  const sum = (name) => models.reduce((total, model) => total + (amount(model?.[name]) || 0), 0);
  return { calls: sum("requests"), input: sum("inputTokens") + sum("cacheReadTokens") + sum("cacheCreateTokens"), output: sum("outputTokens"), cacheRead: sum("cacheReadTokens") };
}

async function readCrs({ origin }, key) {
  const [stats, tokens] = await Promise.all([askJson(`${origin}/apiStats/api/user-stats`, { body: { apiKey: key } }), crsTokens({ origin }, key).catch(() => ({}))]);
  const data = stats?.data;
  const limits = data?.limits;
  const cost = amount(limits?.currentDailyCost);
  if (cost === null) throw failure("返回的不是账单", 200);
  const share = (used, limit) => (amount(limit) > 0 && amount(used) !== null ? Math.min(100, (amount(used) / amount(limit)) * 100) : null);
  const total = amount(limits.totalCostLimit);
  return {
    cost,
    calls: null,
    ...tokens,
    balance: total > 0 ? Math.max(0, total - (amount(limits.currentTotalCost) || 0)) : null,
    windows: [
      { name: spanOf(limits.rateLimitWindow), used: share(limits.currentWindowCost, limits.rateLimitCost) ?? share(limits.currentWindowRequests, limits.rateLimitRequests), resetsAt: iso(limits.windowEndTime) },
      { name: "1 day", used: share(cost, limits.dailyCostLimit), resetsAt: null },
      { name: "7 days · Opus", used: share(limits.weeklyOpusCost, limits.weeklyOpusCostLimit), resetsAt: null },
    ].filter((w) => w.name && w.used !== null),
    pool: poolOf(data.accounts?.details),
  };
}

const READERS = { "new-api": readNewApi, sub2api: readSub2api, crs: readCrs, credit: async (relay, key) => ({ cost: null, ...(await readCredit(relay, key)) }) };

/** 中转站提供的模型。Claude 走 Anthropic 接口，别家走 OpenAI 接口，除非中转站说只支持 Anthropic。 */
export async function readRelayModels(origin, key) {
  const { host } = new URL(origin);
  const reply = await askJson(`${origin}/v1/models`, { key }).catch((error) => {
    throw failure(`没有取到 ${host} 的模型：${error.status === 200 ? "返回的不是模型列表" : error.message}`, error.status);
  });
  if (!Array.isArray(reply?.data)) throw failure(`没有取到 ${host} 的模型：返回的不是模型列表`, 200);
  return reply.data.filter((m) => typeof m?.id === "string" && m.id).slice(0, 2000).map((m) => {
    const types = Array.isArray(m.supported_endpoint_types) ? m.supported_endpoint_types : [];
    return { id: m.id, name: m.display_name || m.id, api: /claude/i.test(m.id) || (types.includes("anthropic") && !types.includes("openai")) ? "anthropic" : "chat" };
  });
}

/** 保存之前先真的读一次，填错了当场就能知道。 */
export async function tryRelay(origin, key) {
  const { host } = new URL(origin);
  try {
    const relay = await identify([origin], key);
    if (!relay.kind) throw failure(`${host} 没有认出这把密钥，或者没有开放余额和用量查询，读不到数据。`, 200);
    return await READERS[relay.kind](relay, key, { start: new Date().setHours(0, 0, 0, 0), kept: null });
  } catch (error) {
    if (error.status === 401 || error.status === 403) throw failure(`${host} 不认这把密钥，请检查有没有填错。`, error.status);
    if (error.status === 200) throw error;
    throw failure(`${host} ${error.message}，请检查地址，或者过一会儿再试。`);
  }
}

/** 时长统一用 Magpie 的英文写法，它会翻译成界面语言。 */
function spanOf(minutes) {
  if (!(amount(minutes) > 0)) return "";
  const [n, unit] = minutes % 1440 === 0 ? [minutes / 1440, "day"] : minutes % 60 === 0 ? [minutes / 60, "hour"] : [minutes, "minute"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

const SPANS = [
  [/^(window_?5h|five_?hour|5h|primary)$/i, "5 hours"],
  [/^(window_?7d|seven_?day|7d|week(ly)?|secondary)$/i, "7 days"],
  [/^(window_?30d|monthly?|30d)$/i, "30 days"],
];

function windowOf(name, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  // claude-relay-service 的 Claude 账号只说窗口什么时候结束，不说用了多少。
  if (name === "sessionWindow") return value.hasActiveWindow && iso(value.windowEnd) ? { name: "5 hours", used: null, resetsAt: iso(value.windowEnd) } : null;
  const span = spanOf(value.windowMinutes ?? value.window_minutes) || SPANS.find(([test]) => test.test(name))?.[1];
  const directUsed = amount(value.utilization ?? value.usedPercent ?? value.used_percent ?? value.used_pct);
  const left = amount(value.remaining_pct ?? value.remainingPercent ?? value.remaining_percent);
  const used = directUsed ?? (left !== null && left <= 100 ? Math.max(0, 100 - left) : null);
  if (!span || used === null) return null;
  const relSec = amount(value.reset_in_seconds ?? value.resetInSeconds ?? value.resets_in_seconds);
  const resetsAt = iso(value.resetsAt ?? value.resets_at ?? value.resetAt ?? value.reset_at)
    ?? (relSec !== null && relSec > 0 ? new Date(Date.now() + relSec * 1000).toISOString() : null);
  // 过了重置时间，窗口已经重新开始，旧的比例不算数。
  return resetsAt && Date.parse(resetsAt) <= Date.now() ? { name: span, used: 0, resetsAt: null } : { name: span, used: Math.min(100, used), resetsAt };
}

const PLATFORMS = { claude: "Claude", anthropic: "Claude", openai: "OpenAI", codex: "OpenAI", gemini: "Gemini", google: "Gemini" };
const STOPPED_STATUS = /^(offline|disabled|error|paused|rate_limited|cooldown|unavailable)$/i;

/**
 * 从公开的数据里找出每个上游账号的用量窗口，按平台合成号池的平均值。找不到就返回 null。
 * 只有一个平台时 platform 是空的，不用专门写出来。
 */
export function poolOf(json) {
  const accounts = [];
  (function walk(node, off, platform, depth) {
    if (!node || typeof node !== "object" || depth > 6 || accounts.length >= 500) return;
    const stopped = off || node.schedulable === false || node.isActive === false || node.health === "unavailable"
      || (typeof node.status === "string" && STOPPED_STATUS.test(node.status));
    const named = typeof node.platform === "string" ? PLATFORMS[node.platform.toLowerCase()] || node.platform.slice(0, 20) : platform;
    const windows = Object.entries(node).map(([name, value]) => windowOf(name, value)).filter(Boolean);
    if (windows.length) {
      const rawLabel = typeof node.label === "string" && node.label.trim()
        ? node.label.trim().slice(0, 24)
        : typeof node.name === "string" && node.name.trim()
          ? node.name.trim().slice(0, 24)
          : "";
      accounts.push({
        off: stopped,
        platform: named,
        label: rawLabel,
        windows: [...windows].sort((x, y) => hoursIn(x.name) - hoursIn(y.name)),
      });
    } else for (const child of Object.values(node)) walk(child, stopped, named, depth + 1);
  })(json, false, "", 0);
  if (!accounts.length) return null;
  const usable = accounts.filter((account) => !account.off);
  const platforms = [...new Set(usable.map((account) => account.platform))].sort();
  const items = usable.map((account, i) => ({
    label: account.label || (usable.length > 1 ? `${account.platform || "号池"} #${i + 1}` : account.platform || "号池"),
    platform: platforms.length > 1 ? account.platform : "",
    windows: account.windows,
  }));
  return {
    accounts: accounts.length,
    usable: usable.length,
    items,
    windows: platforms.flatMap((platform) => {
      const all = usable.filter((account) => account.platform === platform).flatMap((account) => account.windows);
      return [...new Set(all.map((w) => w.name))].sort((x, y) => hoursIn(x) - hoursIn(y)).map((name) => {
        const same = all.filter((w) => w.name === name);
        const told = same.filter((w) => w.used !== null);
        return {
          platform: platforms.length > 1 ? platform : "",
          name,
          used: told.length ? told.reduce((sum, w) => sum + w.used, 0) / told.length : null,
          resetsAt: same.map((w) => w.resetsAt).filter(Boolean).sort()[0] || null,
        };
      });
    }),
  };
}
const hoursIn = (name) => parseInt(name, 10) * ({ minute: 1 / 60, hour: 1, day: 24 }[name.match(/minute|hour|day/)?.[0]] ?? 1e6);

/** 号池页面是公开的，读它时不带密钥。兼容 sub2api-upstream-status（/api/upstream-status）与 Lyn-Relay（/_quota/api）。 */
export async function readPool(address) {
  const url = new URL(address);
  url.hash = "";
  const apis = ["/api/upstream-status", "/_quota/api"];
  const basePath = url.pathname.replace(/\/+$/, "");
  let trouble = null;
  for (const place of new Set([url.href, ...apis.map((api) => `${url.origin}${basePath}${api}`), ...apis.map((api) => `${url.origin}${api}`)])) {
    try {
      const pool = poolOf(await askJson(place, { redirect: "follow" }));
      if (pool) return pool;
    } catch (error) {
      if (!error.status) trouble = error;
    }
  }
  throw trouble ? failure("打不开这个页面") : failure("这个页面没有提供能读的额度数据", 200);
}

const idOf = (...parts) => createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 16);

export function createBilling({ dataDir, configDir }) {
  const file = join(dataDir, "bills.json");
  const running = new Map(); // 同一份账同时只读一次

  const load = () => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return {};
    }
  };
  function put(id, record) {
    const saved = load();
    // 一周没再读过的，多半是已经删掉的供应商。
    for (const [key, { at }] of Object.entries(saved)) if (Date.now() - at > 7 * 24 * 60 * MINUTE) delete saved[key];
    saved[id] = { ...record, at: Date.now() };
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const draft = `${file}.${process.pid}.tmp`;
    writeFileSync(draft, JSON.stringify(saved), { mode: 0o600 });
    renameSync(draft, file);
  }

  async function readBill(id, { origins, key, seen }) {
    const now = new Date();
    const day = dayOf(now);
    const old = load()[id];
    const kept = old?.day === day ? old : null;
    try {
      const relay = old?.relay?.kind ? old.relay : await identify(origins, key);
      const bill = relay.kind ? await READERS[relay.kind](relay, key, { start: new Date(now).setHours(0, 0, 0, 0), kept }) : { cost: null };
      put(id, { day, relay, seen, ...bill });
    } catch (error) {
      // 沿用今天读到过的数。下次重新认一遍，中转站可能换了程序。
      put(id, { ...(kept || { day, cost: null }), relay: null, seen, error: error.message });
    }
  }
  const readPage = (id, address) => readPool(address).then((pool) => put(id, { pool }), (error) => put(id, { pool: load()[id]?.pool || null, error: error.message }));

  /** 立刻返回手头已有的账；到时间的在后台重读，读完再调用一次就是新的。 */
  function read({ calls, costs, pools = {}, refresh = false }) {
    const saved = load();
    const day = dayOf(new Date());
    const targets = billTargets(configDir);
    const bills = new Map();
    // 两个供应商可能用同一把密钥，账只能算一次。
    for (const { id: provider, origins, keys, own } of targets) for (const key of keys.slice(0, MOST_KEYS)) {
      const id = idOf(...origins, key);
      if (!bills.has(id)) bills.set(id, { origins, key, users: [], own });
      bills.get(id).users.push(provider);
    }
    const jobs = [];
    for (const [id, bill] of bills) {
      const record = saved[id];
      const seen = bill.users.reduce((sum, user) => sum + (calls.get(user) || 0), 0);
      const patience = record?.error ? RETRY : record?.relay?.kind === "" ? UNKNOWN : bill.own ? OUTSIDE : record?.seen === seen ? QUIET : BUSY;
      if (refresh || !record || (record.day !== day && record.relay?.kind !== "") || Date.now() - record.at > patience) jobs.push([id, () => readBill(id, { ...bill, seen })]);
    }
    const pages = new Map(Object.entries(pools).map(([provider, address]) => [provider, idOf("pool", address)]));
    for (const [provider, id] of pages) {
      const record = saved[id];
      if (refresh || !record || Date.now() - record.at > (record.error ? RETRY : BUSY)) jobs.push([id, () => readPage(id, pools[provider])]);
    }
    const waiting = jobs.filter(([id]) => !running.has(id));
    const work = async () => {
      for (let job; (job = waiting.shift());) {
        await job[1]().catch((error) => console.error(`账单没有保存：${error.message}`));
        running.delete(job[0]);
      }
    };
    const fresh = waiting.map(([id]) => id);
    const all = Promise.all(Array.from({ length: Math.min(4, waiting.length) }, work));
    for (const id of fresh) running.set(id, all);

    const found = new Map();
    for (const { id: provider, origins, keys, topUpRate } of targets) {
      const parts = keys.slice(0, MOST_KEYS).map((key) => {
        const id = idOf(...origins, key);
        const { users } = bills.get(id);
        const whole = users.reduce((sum, user) => sum + (costs.get(user) || 0), 0);
        const share = users.length === 1 ? 1 : whole ? (costs.get(provider) || 0) / whole : 1 / users.length;
        return { ...(saved[id]?.day === day || saved[id]?.relay?.kind === "" ? saved[id] : {}), share };
      });
      const told = parts.filter((p) => Number.isFinite(p.cost));
      const add = (name) => told.reduce((sum, p) => sum + p[name] * p.share, 0);
      found.set(provider, {
        cost: told.length ? add("cost") * (topUpRate || 1) : null,
        currency: parts.find((p) => p.currency)?.currency || "USD",
        converted: topUpRate > 0,
        calls: told.length && told.every((p) => Number.isFinite(p.calls)) ? add("calls") : null,
        // 有请求却没有一个 token，是中转站没记，不是真的没用。
        tokens: told.length && told.every((p) => Number.isFinite(p.input) && (p.input + p.output > 0 || !p.calls)) ? { input: add("input"), output: add("output"), cacheRead: add("cacheRead") } : null,
        unlimited: parts.some((p) => p.unlimited),
        partial: told.length > 0 && (told.length < keys.length || told.some((p) => p.partial)),
        waiting: parts.some((p) => p.cost === undefined), // 今天还一次都没读到，也还没有失败
        error: parts.find((p) => p.error)?.error || "",
        balance: parts.map((p) => p.balance).find(Number.isFinite) ?? null,
        windows: parts.find((p) => p.windows?.length)?.windows || [],
        pool: parts.find((p) => p.pool)?.pool || null,
      });
    }
    for (const [provider, id] of pages) {
      const record = saved[id];
      found.set(provider, { cost: null, windows: [], ...found.get(provider), ...(record?.pool ? { pool: record.pool } : {}), poolError: record?.error || "" });
    }
    const pending = [...running.values()];
    return { found, pending: pending.length ? Promise.all(pending) : null };
  }

  return { read };
}
