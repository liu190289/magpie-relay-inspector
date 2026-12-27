"use strict";
// 今日用量页：花了多少、还剩多少、什么时候重置，还有菜单栏的设置。

let usage = null;
let usageAsked = 0;
let usageTimer = 0;

const source = createPicker($("source"), { label: "菜单栏显示", onPick: guard(async () => {
  renderPreview();
  if (state.menuBar.enabled) await saveMenuBar();
}) });
const poolRelay = createPicker($("pool-relay"), { label: "中转站", onPick: () => {} });

/* 限额 */
const leftOf = (w) => Math.max(0, Math.round(100 - w.used));
const tightest = (windows) => windows.reduce((worst, w) => (w.used !== null && (!worst || w.used > worst.used) ? w : worst), null);
/** 一家的全部限额，号池排在前面。可用账号 ≤ 6 个时逐号独立展示，更多时按号池平均显示。 */
const poolLimitsOf = (pool) => {
  if (Array.isArray(pool?.items) && pool.items.length > 0 && pool.items.length <= 6) {
    return pool.items.flatMap((acc) => (acc.windows || []).map((w) => ({ ...w, label: `${acc.label} · ${spanName(w.name)}` })));
  }
  return (pool?.windows || []).map((w) => ({ ...w, label: `${w.platform && `${w.platform} `}号池 ${spanName(w.name)}` }));
};
const limitsOf = (r) => [
  ...poolLimitsOf(r.pool),
  ...r.limits.flatMap(({ who, windows }) => windows.map((w) => ({ ...w, label: spanName(w.name), who: r.limits.length > 1 ? who : "" }))),
];

/** 最该看的那一家：今天用得最多、又能读到额度的。有余额先看余额，没有就看剩得最少的限额。 */
function purse(rows) {
  const r = rows.find((row) => row.balance || tightest(limitsOf(row)));
  if (!r) return { value: "—", note: "还没有读到额度" };
  const w = tightest(limitsOf(r));
  if (r.balance) return { value: r.balance, note: `${r.name}${w ? `，${w.label}剩 ${leftOf(w)}%` : ""}` };
  return { value: `${leftOf(w)}%`, note: `${r.name}，${w.label}${w.resetsAt ? `，${resetText(w.resetsAt)}` : ""}` };
}

/* 竖线：一根是一个小时 */
const hourAxis = [0, 6, 12, 18].map((at) => ({ at, label: `${at} 点`, align: at ? "center" : "left" }));
const noHours = Array.from({ length: 24 }, (_, h) => ({ label: String(h), tokens: 0, calls: 0 }));
function hourScene() {
  const hours = usage?.hours.length ? usage.hours : noHours;
  const now = new Date().getHours();
  return {
    bars: hours.map((h, i) => ({ value: h.tokens, split: h.tokens ? h.cacheRead / h.tokens : 0, tick: true, style: h.tokens ? "hour" : i === now ? "now" : "rest" })),
    place(i, width) {
      const pitch = (width - 44) / 24;
      return [i * pitch, Math.min(14, pitch * 0.56)];
    },
    scale: (v) => v,
    axis: hourAxis,
    floor: 1,
    steps(top) {
      const rough = top / 3;
      const unit = 10 ** Math.floor(Math.log10(rough));
      const size = [1, 2, 5, 10].find((m) => m * unit >= rough) * unit;
      return top > 1.04 ? [3, 2, 1].map((n) => n * size) : [];
    },
    unit: (n) => short(n).replace(/\.?0+(?=[A-Z])/, ""),
    describe(i) {
      const h = hours[i];
      if (!h?.calls) return i === now ? { title: `${Number(h.label)} 点`, note: "这个小时还没有请求" } : null;
      return { title: `${Number(h.label)} 点到 ${Number(h.label) + 1} 点`, note: `${short(h.tokens)} token，${percent(h.hitRate)} 来自缓存` };
    },
  };
}

/* 费用 */
const costNumber = el("span", { className: "number" });
function usageTitle({ totals, rows }) {
  if (!totals.calls && !totals.cost) return ["今天还没有请求"];
  if (!rows.some((r) => (r.calls || r.cost) && !r.login)) return [`今天用了 ${short(totals.tokens)} token`];
  const entries = Object.entries(totals.byCurrency || {}).filter(([, v]) => v > 0);
  if (entries.length > 1) {
    const joined = entries.map(([c, v]) => money(v, c)).join(" + ");
    roll(costNumber, joined);
    return [`今天${totals.guessed ? "大约" : totals.partial ? "至少" : ""}花了 `, costNumber];
  }
  roll(costNumber, money(totals.cost, totals.currency));
  return [`今天${totals.guessed ? "大约" : totals.partial ? "至少" : ""}花了 `, costNumber];
}

/** 说清楚费用是怎么来的。 */
function costNote({ rows, totals }) {
  const used = rows.filter((r) => r.calls || r.cost);
  const relays = used.filter((r) => r.relay);
  const [billed, rated, listed] = ["bill", "rate", "list"].map((basis) => relays.filter((r) => r.basis === basis));
  const missing = [...rated, ...listed];
  const way = !listed.length ? "按你在 Magpie 里设的倍率计算" : !rated.length ? "按公开价格估算" : "按你设的倍率或公开价格估算";
  const names = missing.length > 3 ? `${missing.length} 家` : missing.map((r) => r.name).join("、");
  const logins = used.length > 0 && totals.worth > 0;
  const parts = [];
  if (logins && used.every((r) => r.login)) return `都是订阅账号，不按用量收费。按公开价格折算，相当于 ${money(totals.worth)}。`;
  if (relays.some((r) => r.waiting)) parts.push("正在读中转站的账单，费用先按公开价格估算。");
  else if (billed.length) parts.push(missing.length ? `费用是中转站实际扣掉的，只有${after(before(names))}读不到账单，${way}。` : "费用是中转站实际扣掉的。");
  else if (missing.length) parts.push(`没有读到中转站的账单，费用${way}${listed.length ? "，和实际扣费可能不同" : ""}。`);
  else if (used.length) parts.push("费用按公开价格计算。");
  if (logins) parts.push("订阅账号不按用量收费，没有算进来。");
  return parts.join("");
}

function costCell(r) {
  if (r.unknown) return el("span", { title: r.waiting ? "正在读取" : r.billError ? `没有读到：${r.billError}` : "这个中转站没有开放费用查询" }, "—");
  const rough = r.basis === "list" && (r.relay || r.login) && r.cost > 0;
  const about = () => {
    if (r.basis === "bill") return r.partial ? "账单不完整" : r.converted ? "实际扣费，按充值折扣折算" : r.ratio !== null && Math.abs(r.ratio - 1) > 0.005 ? `公开价 ×${Number(r.ratio.toFixed(2))}` : "实际扣费";
    if (r.basis === "rate") return "按你设的倍率";
    return r.login ? "折算，不收费" : r.relay ? "按公开价估算" : "公开价";
  };
  return el("span", { title: r.billError ? `账单没有读到：${r.billError}` : null }, `${rough ? "≈" : r.partial ? "至少 " : ""}${money(r.cost, r.currency)}`, (r.calls > 0 || r.cost > 0) && el("small", {}, about()));
}

const NEXT_CURRENCY = { "": "CNY", CNY: "USD", USD: "" };
const CURRENCY_LABEL = { "": "自动", CNY: "¥", USD: "$" };
async function cycleCurrency(providerId) {
  const cur = (state.currencies || {})[providerId] || "";
  const next = NEXT_CURRENCY[cur] ?? "";
  state.currencies = await api("currencies", { method: "POST", body: { provider: providerId, currency: next } });
  await loadUsage();
}

function renderUsage(stagger) {
  const ready = usage || { rows: [], totals: { tokens: 0, output: 0, cacheRead: 0, calls: 0, errors: 0, hitRate: null }, hours: [] };
  const { totals, rows } = ready;
  const title = usage ? usageTitle(usage) : ["正在读取今天的用量"];
  swap($("title"), title, title.length > 1 ? title[0] : title.join());
  swap($("caption"), usage ? `${clock(usage.at)} 更新。${costNote(usage)}${usage.quotaError ? `额度没有读到：${usage.quotaError}` : ""}` : "");
  swap($("aside"), [button("刷新", async (e) => {
    const node = e.currentTarget;
    node.disabled = true;
    try {
      await loadUsage(true);
    } finally {
      node.disabled = false;
    }
  })], "usage");
  swap($("legend"), `每小时用掉的 token${rows.some((r) => r.elsewhere) ? "（只有经过 Magpie 的）" : ""}，浅色部分来自缓存`);
  setColumn(0, { name: "剩余额度", ...purse(rows) });
  setColumn(1, { name: "Token", value: short(totals.tokens), note: `其中输出 ${short(totals.output)}` });
  setColumn(2, { name: "缓存命中", value: percent(totals.hitRate), note: totals.hitRate === null ? "还没有用量" : `${short(totals.cacheRead)} 来自缓存` });
  setColumn(3, { name: "请求", value: totals.calls.toLocaleString("en-US"), unit: "次", note: totals.errors ? `${totals.errors} 次出错` : "没有出错" });
  stage.show(hourScene(), { stagger, label: `今天每小时的 token 用量，共 ${short(totals.tokens)}` });
}

/* 剩余额度：每家一组，每个限额一行 */
function quotaRow(w) {
  const left = w.used === null ? null : leftOf(w);
  return [
    el("span", { className: "what" }, w.label, w.who && el("small", {}, w.who)),
    el("span", { className: "track" }, left > 0 && el("span", { className: `fill ${left < 10 ? "abnormal" : ""}`, style: `width:${left}%` })),
    el("span", { className: "much" }, left === null ? "—" : `剩 ${left}%`),
    el("span", { className: "reset" }, w.resetsAt && resetText(w.resetsAt), w.resetsAt && el("small", {}, untilText(w.resetsAt))),
  ];
}
function quotaGroup(r) {
  const address = state.pools[r.id];
  const { accounts = 0, usable = 0, error = "" } = r.pool || {};
  const about = error ? `号池页面没有读到：${error}` : accounts ? `号池有 ${accounts} 个账号，${usable === accounts ? "都可用" : usable ? `${usable} 个可用` : "现在都不可用"}` : "";
  return [
    el("div", { className: "whose" }, el("b", {}, r.name), about && el("small", { className: error || (accounts && !usable) ? "abnormal" : "" }, about),
      address && el("button", { type: "button", className: "remove", title: `不再读 ${address}`, "aria-label": `删除${after(before(r.name))}的号池页面`, onclick: guard(() => savePool(r.id, "")) }, cross())),
    ...limitsOf(r).map(quotaRow),
  ];
}

const quietly = (node, key, draw) => {
  if (node.dataset.of === key) return;
  node.dataset.of = key;
  node.replaceChildren(...draw().flat(Infinity));
};
function renderUsageDetails() {
  const { rows } = usage;
  const limited = rows.filter((r) => r.pool || r.limits.length);
  const relays = rows.filter((r) => r.relay);
  const quotas = $("quotas");
  quotas.hidden = !limited.length && !relays.length;
  $("quota-list").hidden = !limited.length;
  $("pool-ask").hidden = !relays.length;
  // 有限额时放在最前面；没有时只剩一个添加入口，放到最后。
  if (limited.length) $("usage-details").prepend(quotas);
  else $("usage-details").append(quotas);
  poolRelay.set(relays.map((p) => ({ value: p.id, title: p.name, note: state.pools[p.id] })), relays.some((p) => p.id === poolRelay.value) ? poolRelay.value : relays[0]?.id ?? "");
  // 钟点也算进去，“还有多久”才会跟着变。
  quietly($("quota-list"), JSON.stringify([limited.map((r) => [r.name, r.pool, r.limits]), state.pools, clock(usage.at)]), () => limited.map(quotaGroup));

  const purseText = (r) => {
    const w = tightest(limitsOf(r));
    return r.balance || (w ? `剩 ${leftOf(w)}%` : r.balanceError ? "没有读到" : "—");
  };
  const lowBalance = (r) => {
    const m = /^[$¥￥](\d+(?:\.\d+)?)$/.exec(r.balance || "");
    if (!m) return false;
    const val = Number(m[1]);
    return r.currency === "CNY" ? val < 5 : val < 1;
  };
  const isDefaultRelay = (r) => state.defaultRelay?.host && (r.host === state.defaultRelay.host || r.name === state.defaultRelay.host);
  quietly($("providers"), JSON.stringify([rows, state.currencies]), () => (rows.length ? [
    el("div", { className: "heads" }, ["供应商", "额度", "费用", "Token", "请求", "缓存命中"].map((h) => el("span", {}, h))),
    rows.map((r) => {
      const curSet = (state.currencies || {})[r.id] || "";
      const low = lowBalance(r);
      return el("div", { className: "line" },
        el("span", {},
          el("b", {}, r.name),
          el("small", {},
            r.relay ? "中转站" : r.login ? "订阅账号" : "官方渠道",
            r.relay && el("button", { type: "button", className: "cur-btn", title: "切换该中转站显示币种（自动 / ¥ / $）", onclick: guard(() => cycleCurrency(r.id)) }, curSet ? CURRENCY_LABEL[curSet] : (r.currency === "CNY" ? "¥" : "$")))),
        el("span", { title: r.balanceError || (low ? "余额较低，建议提前充值避免触发并发预扣 429" : null), className: low ? "low-bal" : null },
          purseText(r),
          low && isDefaultRelay(r) && state.defaultRelay?.rechargeUrl && el("a", { className: "topup-link", href: state.defaultRelay.rechargeUrl, target: "_blank", rel: "noopener noreferrer" }, "充值")),
        costCell(r), el("span", {}, r.uncounted ? "—" : short(r.tokens)), el("span", {}, r.uncounted && !r.calls ? "—" : String(r.calls)),
        el("span", { className: "hit" }, el("i", { className: "track" }, r.hitRate > 0 && el("i", { className: "fill", style: `width:${r.hitRate * 100}%` })), percent(r.hitRate)));
    }),
  ] : [el("p", { className: "empty" }, "今天还没有用量，也没有能显示额度的供应商。")]));
}

/* 号池页面 */
async function savePool(provider, url) {
  state.pools = await api("pools", { method: "POST", body: { provider, url } });
  await loadUsage();
}
$("pool-open").addEventListener("click", () => {
  $("pool-open").hidden = true;
  $("pool-form").hidden = false;
  if (!$("pool-url").value.trim() && state.defaultRelay?.poolUrl) $("pool-url").value = state.defaultRelay.poolUrl;
  enter($("pool-form"));
  $("pool-url").focus();
});
$("pool-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const url = $("pool-url").value.trim();
  if (!url) return $("pool-url").focus();
  $("pool-error").hidden = true;
  $("pool-save").disabled = true;
  swap($("pool-save"), "正在读取");
  try {
    await savePool(poolRelay.value, /^https?:/i.test(url) ? url : `https://${url}`);
    $("pool-url").value = "";
    $("pool-form").hidden = true;
    $("pool-open").hidden = false;
  } catch (error) {
    // 表单在页面下方，错误要写在旁边才看得见
    $("pool-error").textContent = error.message;
    $("pool-error").hidden = false;
  } finally {
    $("pool-save").disabled = false;
    swap($("pool-save"), "读取");
  }
});

/* 菜单栏 */
const cards = (value) => usage?.cards[value]?.balance?.split(" · ").filter(Boolean) || [];
function renderPreview() {
  const parts = cards(source.value);
  const pairs = parts.length ? [] : [el("span", {}, el("i", {}, "还没有中转站"))];
  for (let i = 0; i < parts.length; i += 2) pairs.push(el("span", {}, parts.slice(i, i + 2).map((p) => el("i", {}, p))));
  swap($("preview"), [el("b", {}, "中"), ...pairs], parts.join());
}
async function saveMenuBar() {
  state.menuBar = await api("menubar", { method: "POST", body: { source: source.value } });
  renderPin();
}
function renderPin() {
  $("pin").disabled = Boolean(state.menuBar.enabled);
  swap($("pin"), state.menuBar.enabled ? "已启用" : "启用");
}
$("pin").addEventListener("click", guard(async () => {
  await saveMenuBar();
  swap($("caption"), "已启用。最后一步：打开 Magpie 的“设置”里的“额度”，在“菜单栏显示额度”里勾选“中转站用量”。");
}));

/** 本地服务会先给手头有的数，账单还在读的话，过一会儿再取一次。 */
async function loadUsage(refresh = false) {
  const turn = ++usageAsked;
  clearTimeout(usageTimer);
  const next = await api(`usage${refresh ? "?refresh=1" : ""}`);
  if (turn !== usageAsked) return;
  usage = next;
  if (usage.pending) usageTimer = setTimeout(() => loadUsage().catch(() => {}), 700);
  source.set([{ value: "", title: "自动", note: "今天用得最多的中转站" }, { value: "total", title: "全部合计", note: "不显示额度" }, ...usage.rows.map((r) => ({ value: r.id, title: r.name, note: r.brief || "没有额度" }))], source.value || state.menuBar.source || "");
  renderPreview();
  renderPin();
  renderUsageDetails(); // 不在这一页时也先画好，切过来就能直接看
  if (tab === "usage") renderUsage(0);
}
