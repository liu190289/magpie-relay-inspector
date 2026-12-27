"use strict";
const query = new URLSearchParams(location.search);
const TABS = { check: "bar", usage: "menubar", history: "finder" }; // 每一页用哪条选择栏
const APIS = { anthropic: "Anthropic Messages", chat: "OpenAI Chat", responses: "OpenAI Responses" };
const SHORT = { injection: "注入", fingerprint: "真伪", ability: "智商", cache: "缓存" };
// 没测过时的浅色线：大概要等多久（毫秒）。只是示意，不是测量结果。
const TYPICAL = {
  injection: [3200, 4300, 3600, 3400, 2400, 3900, 2800],
  fingerprint: [15000, 13500, 16000, 17000, 18500, 16500, 3600, 4300, 3500, 4000, 3700, 4200, 3400, 3900, 4400, 1800],
  ability: [16500, 18400, 17500, 17000, 20100, 24000, 26500],
  cache: [4300, 2500, 2700, 2400, 4200],
};
const NEW = "\nnew"; // 供应商的编号里不会有换行，不怕撞名
const CLAUDE = /claude|opus|sonnet|haiku|fable/i;

let state = { providers: [], checks: [], official: [], baselines: {}, menuBar: {}, pools: {}, currencies: {}, defaultRelay: { name: "Lyn-Relay", host: "api.lyn-relay.win", origin: "https://api.lyn-relay.win", poolUrl: "https://api.lyn-relay.win/quota", rechargeUrl: "https://api.lyn-relay.win/purchase" } };
let models = {};
let jobs = [];
let tab = "check";
let job = null; // 正在看的那次检测
let picks = new Set();
let quickMode = false; // 快速体检：缩减签名与缓存轮次，默认跳过高消耗智商题
let compareIds = []; // 记录页选中要横向对比的 2 条记录
let comparePair = null; // 已加载的对比详情 [jobA, jobB]
let slots = []; // 每根线对应哪项检测的第几次请求
let polling = 0;
let guessed = true; // 模型是自动填的，不是用户选的
let asked = 0;
const started = new Map(); // 每个进行中的请求是从什么时候开始等的

/* 主题：默认跟随系统；嵌在 Magpie 里时换成窗口当前的颜色和字体 */
const dark = matchMedia("(prefers-color-scheme: dark)");
function setTheme({ dark: isDark, tokens = {}, wall = false }) {
  const root = document.documentElement;
  root.dataset.theme = isDark ? "dark" : "light";
  root.toggleAttribute("data-wall", wall);
  for (const name of ["bg", "card", "fg", "fg-2", "muted", "line", "accent", "accent-fg", "font", "code"]) {
    if (typeof tokens[name] === "string" && /^[\w\s#(),.%/"'-]{1,300}$/.test(tokens[name])) root.style.setProperty(`--${name}`, tokens[name]);
  }
  document.dispatchEvent(new Event("themechange"));
}
const ownTheme = () => setTheme({ dark: query.has("theme") ? query.get("theme") === "dark" : dark.matches });
ownTheme();
dark.addEventListener("change", () => query.has("theme") || ownTheme());

if (parent !== window) {
  addEventListener("message", (event) => {
    const message = event.data;
    if (event.source !== parent || message?.magpie !== 1) return;
    const theme = message.event === "theme" ? message.data : message.id === "relay-inspector" ? message.result : null;
    if (typeof theme?.dark === "boolean") setTheme(theme);
    // 供应商菜单里的“检测中转站”
    if (message.event === "action" && message.data?.provider?.id) {
      query.set("provider", message.data.provider.id);
      if (state.checks.length) guard(async () => {
        await show("check");
        await fromMenu(message.data.provider.id);
      })();
    }
  });
  parent.postMessage({ magpie: 1, id: "relay-inspector", method: "hello" }, "*");
}

/* 选择栏 */
const relay = createPicker($("relay"), { label: "中转站", onPick: () => (fillModels(), latest()) });
const model = createPicker($("model"), { label: "模型", typed: true, placeholder: "选一个模型", onPick: () => ((guessed = false), fillVia(), latest()) });
const via = createPicker($("via"), { label: "调用方式", onPick: () => (fillChecks(), render()) });
const checks = createPicker($("checks"), { label: "检测项目", multiple: true, onPick: () => (sayChecks(), render()) });

const providerNow = () => state.providers.find((p) => p.id === relay.value.split("\n")[0]);
const manualHost = () => {
  try {
    return new URL($("baseUrl").value).host;
  } catch {
    return "";
  }
};
// 英文名和中文挨着时留一个空格
const before = (name) => (/[\x21-\x7e]$/.test(name) ? `${name} ` : name);
const after = (name) => (/^[\x21-\x7e]/.test(name) ? ` ${name}` : name);

function fillRelays(value) {
  const rows = state.providers.flatMap((p) => {
    const last = jobs.find((j) => j.target.providerId === p.id && j.state === "done");
    const base = { group: p.relay ? "中转站" : "官方渠道" };
    const note = (...parts) => [last && el("em", { className: last.level }, `上次${LEVELS[last.level]}`), parts.filter(Boolean).join("，")];
    // 有几把密钥就列几行，不用再单独选密钥。
    return p.keys.length < 2
      ? [{ ...base, value: p.id, title: p.name, note: note(p.off && "已停用", p.host) }]
      : p.keys.map((k) => ({ ...base, value: `${p.id}\n${k.id}`, title: p.name, face: `${p.name} · ${k.name}`, note: note(k.name, k.off && "已停用") }));
  }).sort((a, b) => (a.group === b.group ? 0 : a.group === "中转站" ? -1 : 1));
  relay.set([...rows, { value: NEW, title: "新的中转站", note: "填地址和密钥，只用于这次检测", group: "临时" }], value);
}

function fillModels(value) {
  const provider = providerNow();
  const manual = !provider;
  $("extra").toggleAttribute("data-on", manual);
  $("extra").firstElementChild.inert = !manual;
  if (manual && !$("baseUrl").value.trim() && state.defaultRelay?.origin) $("baseUrl").value = state.defaultRelay.origin;
  const own = provider ? [...new Set([...provider.models, ...(models[provider.id] || [])])] : [];
  // 还不知道中转站有哪些模型时，列出自带官方数据的 Claude 型号。
  const names = own.length || (provider && !provider.relay) ? own : state.official;
  const claude = names.filter((name) => CLAUDE.test(name));
  guessed = value === undefined;
  model.set([
    ...claude.map((name) => ({ value: name, title: name, group: "Claude" })),
    ...names.filter((name) => !CLAUDE.test(name)).map((name) => ({ value: name, title: name, group: "其他模型，不能验官方签名" })),
    { value: "\nwrite", title: "自己填模型名", note: "中转站用的名字和这里不一样时", group: "没有列出来的", write: "输入模型名" },
  ], value ?? claude.find((name) => name === "claude-opus-5-6") ?? claude[0] ?? names[0] ?? "");
  fillVia();
}

function fillVia(value) {
  const provider = providerNow();
  const apis = provider?.apis || Object.keys(APIS);
  const agent = { value: "agent:anthropic", title: "Claude Code", note: "官方 agent，和平时用起来一样" };
  if (!state.agent) Object.assign(agent, { off: true, note: "这台电脑上没有找到 Claude Code" });
  else if (!apis.includes("anthropic")) Object.assign(agent, { off: true, note: "这个中转站没有 Anthropic 接口" });
  const items = [agent, ...["anthropic", "chat", "responses"].filter((a) => apis.includes(a)).map((a) => ({ value: `direct:${a}`, title: `直连 ${APIS[a]}`, note: "直接请求接口" }))];
  // Claude 模型优先用官方 agent；其他模型优先用 OpenAI 格式的接口。
  const claude = !model.value || CLAUDE.test(model.value);
  const order = claude ? ["agent:anthropic", "direct:anthropic", "direct:chat", "direct:responses"] : ["direct:chat", "direct:responses", "direct:anthropic"];
  const usable = (v) => items.some((item) => item.value === v && !item.off);
  via.set(items, usable(value) ? value : order.find(usable) || "");
  fillChecks();
}

/** 签名只有 Claude 的 Anthropic 接口才有，其他情况有的检测会少发几次请求。 */
const signable = () => (!model.value || /claude[-._\s]/i.test(model.value)) && via.value.endsWith(":anthropic");
/** 这个型号有没有内置的官方数据可以比。 */
const measured = () => signable() && state.official.some((name) => model.value.toLowerCase().replace(/[._\s]+/g, "-").includes(name));
const about = (id) => ({
  injection: "有没有偷偷加内容、改内容",
  fingerprint: signable() ? "是不是官方的，是不是你选的型号" : "背后是不是你选的那个模型",
  ability: measured() ? "和官方比，思考有没有缩水" : "和你设的基准比，有没有变笨",
  cache: "重复的内容有没有按缓存算",
}[id]);
const countOf = (c) => {
  if (!signable()) return c.id === "cache" && quickMode ? 4 : c.basic;
  return quickMode ? (c.quick ?? c.labels.length) : c.labels.length;
};
const plan = () => state.checks.filter((c) => picks.has(c.id));
const total = () => plan().reduce((sum, c) => sum + countOf(c), 0);
const faceOf = (chosen) => {
  if (!chosen.length) return "没有选";
  const prefix = quickMode ? "快速 · " : "";
  return chosen.length === state.checks.length ? `${prefix}全部四项` : `${prefix}${chosen.map((c) => SHORT[c.id]).join("、")}`;
};
const fillChecks = () => checks.set(state.checks.map((c) => ({ value: c.id, title: c.name, note: `${countOf(c)} 次请求，${about(c.id)}` })), picks, faceOf(plan()));
function sayChecks() {
  picks = checks.value;
  checks.say(faceOf(plan()));
}

/** 估算勾选项目的大致 token 与官价范围（美元），帮助用户决定跑快速档还是完整档。 */
function estimateRun() {
  const m = String(model.value || "").toLowerCase();
  const price = /opus|fable|mythos/.test(m) ? [15, 75] : /haiku/.test(m) ? [0.8, 4] : /sonnet/.test(m) ? [3, 15] : /deepseek|qwen|glm|kimi|minimax/.test(m) ? [0.6, 2.4] : /gemini/.test(m) ? [1.25, 10] : [2.5, 10];
  let inTok = 0;
  let outTok = 0;
  for (const c of plan()) {
    if (c.id === "injection") { inTok += 3000; outTok += 500; }
    if (c.id === "cache") { inTok += quickMode ? 12000 : 14000; outTok += 120; }
    if (c.id === "fingerprint") {
      if (signable()) { inTok += quickMode ? 3500 : 9000; outTok += quickMode ? 2200 : 5800; }
      else { inTok += 1200; outTok += 1600; }
    }
    if (c.id === "ability") { inTok += 4500; outTok += 14000; }
  }
  const usd = (inTok * price[0] + outTok * price[1]) / 1e6;
  const low = Math.max(0.01, usd * 0.7);
  const high = Math.max(0.02, usd * 1.4);
  const fmt = (v) => `$${v.toFixed(v < 1 ? 2 : 1)}`;
  return { outTok, range: `${fmt(low)}–${fmt(high)}` };
}

function setQuickMode(next) {
  quickMode = next;
  picks = new Set(next ? ["injection", "fingerprint", "cache"] : state.checks.map((c) => c.id));
  fillChecks();
  render();
}

function choose(id, wantedModel) {
  const p = state.providers.find((provider) => provider.id === id);
  fillRelays(p ? (p.keys.length < 2 ? p.id : `${p.id}\n${(p.keys.find((k) => !k.off) || p.keys[0]).id}`) : NEW);
  fillModels(wantedModel);
  return latest();
}

/** 从供应商菜单点进来的。订阅账号没有密钥，测不了，要说清楚。 */
async function fromMenu(id) {
  await choose(id);
  if (!state.providers.some((p) => p.id === id)) showError(new Error("这个供应商是订阅账号，没有可以直接检测的密钥。它的用量可以在“今日用量”里看。"));
}

/** 选中的中转站和模型以前测过，就直接给出最近一次的结果。 */
const latest = guard(async () => {
  const provider = providerNow();
  const found = jobs.find((j) => j.state !== "cancelled" && j.target.model === model.value && (provider ? j.target.providerId === provider.id : !j.target.providerId && j.target.host === manualHost()));
  await open(found?.id);
});

async function open(id) {
  const turn = ++asked;
  const next = id ? await api(`jobs/${id}`) : null;
  if (turn !== asked) return; // 又选了别的，这个结果不要了
  job = next;
  render(9);
  poll();
}

const start = guard(async () => {
  if (job?.state === "running") return void (await api(`jobs/${job.id}/cancel`, { method: "POST" }));
  if (!model.value) {
    model.open();
    throw new Error("请先选一个模型");
  }
  const [way, interfaceName] = via.value.split(":");
  const [provider, keyId] = relay.value.split("\n");
  const target = { via: way, model: model.value, ...(!provider ? { manual: { baseUrl: $("baseUrl").value, key: $("key").value, api: interfaceName } } : { provider, keyId, api: interfaceName }) };
  $("go").disabled = true;
  try {
    asked++;
    job = await api("jobs", { method: "POST", body: { target, checks: [...picks], mode: quickMode ? "quick" : "full" } });
    stage.wave();
    render();
    poll();
  } finally {
    $("go").disabled = false;
  }
});

function poll() {
  clearTimeout(polling);
  if (job?.state !== "running") return;
  const { id } = job;
  let wait = 250;
  polling = setTimeout(async function again() {
    try {
      const next = await api(`jobs/${id}`);
      if (job?.id !== id) return;
      job = next;
      render();
      showError(null);
      wait = 250;
    } catch (error) {
      showError(error);
      wait = 3000;
    }
    if (job?.state === "running") polling = setTimeout(again, wait);
    else await loadRecords().catch(() => {});
  }, wait);
}

/* 四列：每个页面都用同一种排法 */
const columns = Array.from({ length: 4 }, () => {
  const name = el("button", { type: "button", className: "name" });
  const mark = el("span", { className: "mark" });
  const figure = el("span", { className: "number" });
  const unit = el("span", { className: "unit" });
  const note = el("p", { className: "note" });
  const node = el("div", { className: "column" }, el("div", { className: "top" }, name, mark), el("p", { className: "figure" }, figure, unit), note);
  $("columns").append(node);
  return { node, name, mark, figure, unit, note };
});

function setColumn(i, { name, mark = null, markKey = "", value, unit = "", note = "", jump = null, faint = false }) {
  const c = columns[i];
  const delay = 40 + i * 45; // 从左到右依次换，和竖线的节奏一致
  swap(c.name, name, name, delay);
  swap(c.mark, mark, markKey, delay);
  roll(c.figure, value);
  swap(c.unit, unit, unit, delay);
  swap(c.note, note, note, delay);
  c.name.disabled = !jump;
  c.name.onclick = jump;
  c.node.toggleAttribute("data-faint", faint);
}

const jumpTo = (id) => $(id)?.scrollIntoView({ behavior: calm.matches ? "auto" : "smooth", block: "start" });

/* 检测页 */
const planned = el("span", { className: "number" });
const idleTitle = el("span", {}, "用 ", planned, " 次请求，把它查清楚");
const sent = el("span", { className: "number" });
const spent = el("span");
const runningCaption = el("span", {}, "第 ", sent, " 次请求，", spent);

/** 每项检测挑一个最说明问题的数字。 */
function headlineOf({ id, result }) {
  const { viz, stats, findings, level, summary } = result;
  const flagged = findings.filter((f) => ["abnormal", "suspicious"].includes(f.level));
  if (id === "injection" && viz && (viz.level !== "ok" || !flagged.length)) return { value: short(viz.hidden), unit: "token", note: viz.level === "ok" ? "多出来的输入，在正常范围内" : "每次请求多出来的输入" };
  if (id === "injection" && flagged.length) return { value: String(flagged.length), unit: "处", note: `${flagged.map((f) => f.title).join("、")}有疑点` };
  if (id === "fingerprint" && stats?.rounds) return { value: `${stats.verified}/${stats.rounds}`, note: result.short };
  if (id === "fingerprint" && stats) return { value: `${stats.probability}%`, note: level === "ok" ? `像 ${stats.top}，和你选的一致` : `像 ${stats.top}${level === "unknown" ? "，把握不够" : "，不像你选的"}` };
  if (id === "ability" && stats?.total) return { value: stats.share === null ? `${stats.passed}/${stats.total}` : `${stats.share}%`, note: result.short };
  if (id === "cache" && stats) return { value: `${stats.hits}/${stats.repeats}`, note: level === "ok" ? "重复的内容全部命中" : "重复的内容命中的次数" };
  return { value: "—", note: summary };
}

function verdict() {
  const name = before(job.target.name);
  if (job.state === "cancelled") return "检测已停止";
  const count = (level) => job.checks.filter((c) => c.result?.level === level).length;
  const [bad, odd] = [count("abnormal"), count("suspicious")];
  if (bad || odd) return `${name}有 ${[bad && `${bad} 项异常`, odd && `${odd} 项可疑`].filter(Boolean).join("，")}`;
  if (job.level === "ok") return `${name}没有发现问题`;
  const unsure = job.checks.filter((c) => c.result?.level === "unknown" && !(c.id === "ability" && c.result.stats?.total));
  return job.checks.some((c) => c.result?.level === "ok") ? `${name}没有发现问题，但${unsure.map((c) => c.name).join("、")}没测出来` : "这次没有测出结论";
}

function renderCheck(stagger) {
  const running = job?.state === "running";
  const trace = job?.checks.flatMap((c) => c.trace || []) || [];
  $("fields").inert = running;
  $("bar").toggleAttribute("data-locked", running);
  $("go").toggleAttribute("data-stop", running);
  $("go").toggleAttribute("data-again", Boolean(job) && !running);
  $("go").disabled = !running && !picks.size;
  swap($("go"), running ? "停止" : job ? "再测一次" : "开始检测");

  if (!job) {
    roll(planned, String(total()));
    const est = picks.size ? estimateRun() : null;
    const estText = est ? `预计输出约 ${short(est.outTok)} token（按官价约 ${est.range}，具体看中转站倍率）。` : "";
    swap($("title"), picks.size ? idleTitle : "先选至少一项检测", picks.size ? "idle" : "none");
    swap($("caption"), providerNow()
      ? `${before(providerNow().name)}还没有测过这个模型。${quickMode ? "快速体检跳过高消耗智商题，约 1 分钟。" : ""}${estText}`
      : `填好地址和密钥就能开始。${estText}`);
    swap($("legend"), "每根线是一次请求");
  } else if (running) {
    roll(sent, String(trace.length));
    spent.textContent = `已用 ${Math.floor(job.elapsed / 60_000)}:${String(Math.floor(job.elapsed / 1000) % 60).padStart(2, "0")}`;
    swap($("title"), `正在检测${after(job.target.name)}`);
    swap($("caption"), runningCaption, "running");
    swap($("legend"), "每根线是一次请求，越高等得越久");
  } else {
    const perfParts = [];
    if (job.perf?.avgTtftMs != null) perfParts.push(`平均首字 ${msText(job.perf.avgTtftMs)}`);
    if (job.perf?.avgTps != null) perfParts.push(`${job.perf.avgTps} tok/s`);
    const costPart = job.usage ? `消耗 ${short(job.usage.total)} token（按官价估算约 ${money(job.usage.estUsd || 0)}）` : "";
    const meta = [perfParts.join(" · "), costPart].filter(Boolean).join("；");
    swap($("title"), verdict());
    swap($("caption"), `${job.target.model}，由 ${job.target.via === "agent" ? "Claude Code" : `直连 ${APIS[job.target.api]}`} ${job.mode === "quick" ? "快速体检" : "检测"}。${day(job.createdAt)}，${trace.length || job.requests} 次请求${job.elapsed ? `，用时 ${seconds(job.elapsed)}` : ""}${meta ? `。${meta}` : ""}。`);
    swap($("legend"), "每根线是一次请求，越高等得越久");
  }

  // 空闲时在右上角提供“快速体检 / 完整四项”档位切换；完成后提供设基准与导出报告。
  const scored = job?.checks.some((c) => c.id === "ability" && c.result?.stats?.output && !c.result.viz.baseline?.official);
  swap($("aside"), !job ? [
    button("快速体检", () => setQuickMode(true), { "data-active": quickMode ? "" : null, title: "跳过高消耗智商题、签名缩减为 1 轮，省时省钱" }),
    button("完整四项", () => setQuickMode(false), { "data-active": !quickMode ? "" : null, title: "包含全部四项深度检测" }),
  ] : !running ? [
    scored && button("设为智商基准", async (e) => {
      const node = e.currentTarget;
      state.baselines = await api(`jobs/${job.id}/baseline`, { method: "POST" });
      swap(node, "已设为基准");
    }),
    button("导出报告", async (e) => {
      const node = e.currentTarget;
      const { path } = await api(`jobs/${job.id}/export`, { method: "POST" });
      swap(node, "已存到下载文件夹");
      node.title = path;
    }),
  ] : null, !job ? `mode-${quickMode}` : !running ? job.id : "");

  state.checks.forEach((info, i) => {
    const check = job?.checks.find((c) => c.id === info.id);
    const name = info.name;
    if (!job) return setColumn(i, { name, value: picks.has(info.id) ? String(countOf(info)) : "0", unit: "次请求", note: picks.has(info.id) ? about(info.id) : "这次不测", faint: !picks.has(info.id) });
    if (!check) return setColumn(i, { name, value: "—", note: "这次没有测", faint: true });
    if (check.result) return setColumn(i, { name, mark: badge(check.result.level), markKey: check.result.level, ...headlineOf(check), jump: () => jumpTo(`${job.id}-${check.id}`) });
    if (check.state === "skipped") return setColumn(i, { name, value: "—", note: "没有测到这一项", faint: true });
    const done = check.trace.filter((t) => t.ms !== null).length;
    setColumn(i, { name, mark: check.state === "running" ? spinner() : null, markKey: check.state, value: `${done}/${check.total}`, note: check.state === "running" ? check.step.replace(/\s*\d+\/\d+$/, "") || "准备中" : "排队中", faint: check.state !== "running" });
  });

  stage.show(checkScene(), { stagger, label: job ? `${$("title").textContent}。共 ${trace.length} 次请求。` : "还没有检测" });
  renderSections();
}

/** 宽屏时每组线对齐下面那一列；窄屏时四组连着排，名字写在线下面。 */
function checkScene() {
  const boxes = columns.map((c) => [c.node.offsetLeft, c.node.offsetWidth]);
  const narrow = boxes[1][0] === boxes[3][0];
  const running = job?.state === "running";
  // 浅色的预告线跟着实测的快慢调整，越测越准。
  const spans = running ? slots.map(({ check, k }) => [job.checks.find((c) => c.id === check)?.trace?.[k]?.ms, TYPICAL[check][k]]).filter(([ms]) => ms) : [];
  const pace = spans.reduce((sum, [ms]) => sum + ms, 6000) / spans.reduce((sum, [, usual]) => sum + usual, 6000);
  // 有的检测这次会少发几次请求，多出来的位置空着。
  const limits = Object.fromEntries(state.checks.map((c) => [c.id, job?.checks.find((mine) => mine.id === c.id)?.total ?? countOf(c)]));
  const bars = slots.map(({ check, k }, i) => {
    if (k >= limits[check]) return { style: "rest" };
    const entry = job?.checks.find((c) => c.id === check)?.trace?.[k];
    const included = job ? job.checks.some((c) => c.id === check) : picks.has(check);
    const ghost = included && (!job || running) ? TYPICAL[check][k] * pace : 0;
    if (!entry) return { tick: !ghost, ghost, style: "rest" };
    if (entry.ms !== null) return { value: Math.max(1, entry.ms), style: entry.level || "ok" };
    if (!running) return { tick: true, style: "rest" };
    const id = `${job.id}-${i}`;
    if (!started.has(id)) started.set(id, performance.now() - Math.max(0, job.elapsed - entry.at));
    return { live: started.get(id), ghost, style: "now" };
  });
  return {
    bars,
    place(i, width) {
      const { g, k } = slots[i];
      if (narrow) {
        const pitch = width / (slots.length + 3 * 1.4);
        return [(i + g * 1.4) * pitch, Math.min(8, pitch * 0.62)];
      }
      const [left, box] = boxes[g];
      const pitch = box / 16;
      return [left + k * pitch, Math.min(8, pitch * 0.6)];
    },
    axis: narrow ? narrowAxis : noAxis,
    floor: 1500,
    steps: (top) => (job ? [240, 120, 60, 30, 20, 10, 5, 2, 1, 0.5].map((s) => s * 1000).filter((ms) => ms * 9 > top) : []),
    unit: (ms) => (ms >= 60_000 ? `${ms / 60_000} 分` : `${ms / 1000} 秒`),
    describe(i) {
      const { check, k } = slots[i];
      if (k >= limits[check]) return null;
      const entry = job?.checks.find((c) => c.id === check)?.trace?.[k];
      const title = state.checks.find((c) => c.id === check).labels[k];
      if (!entry) return job && !running ? null : { title, note: job ? "还没轮到" : "还没测" };
      if (entry.ms === null) return { title, note: `已等 ${seconds(performance.now() - (started.get(`${job.id}-${i}`) ?? performance.now()))}` };
      const speed = [entry.ttftMs != null && `首字 ${msText(entry.ttftMs)}`, entry.tps != null && `${entry.tps} tok/s`].filter(Boolean).join(" · ");
      const diag = entry.diagnosis ? `${entry.diagnosis.title}（${entry.diagnosis.advice}）` : "";
      return { title: entry.label, note: [seconds(entry.ms), speed, diag || entry.note].filter(Boolean).join("，") };
    },
  };
}
const noAxis = [];
let narrowAxis = [];

function renderSections() {
  const wanted = job?.checks.filter((c) => c.result) || [];
  const root = $("check-details");
  if (root.dataset.of !== String(job?.id)) {
    root.dataset.of = String(job?.id);
    root.replaceChildren();
  }
  // 只补新完成的，已经展开在看的不重画。
  wanted.forEach((check, i) => {
    if ($(`${job.id}-${check.id}`)) return;
    root.append(enter(section(job, check), i * 70));
  });
  if (job && job.state !== "running" && !root.querySelector(".foot")) root.append(el("p", { className: "foot" }, "一次检测只是线索，不能证明中转站造假。下结论前请多测几次。"));
}

/* 记录页与双站对比（PK） */
function toggleCompare(id) {
  if (compareIds.includes(id)) compareIds = compareIds.filter((x) => x !== id);
  else compareIds = [...compareIds.slice(-1), id];
  if (comparePair && !compareIds.every((x) => comparePair.some((p) => p.id === x))) comparePair = null;
  renderRecords();
  if (tab === "history") renderHistory();
}

async function openCompare() {
  if (compareIds.length !== 2) return;
  comparePair = await Promise.all(compareIds.map((id) => api(`jobs/${id}`)));
  renderRecords();
  if (tab === "history") renderHistory();
}

function compareCell(j, id) {
  const c = (j.checks || []).find((x) => x.id === id);
  if (!c?.result) return el("span", { className: "muted" }, "未测");
  const { viz, stats, level } = c.result;
  let note = "";
  if (id === "injection" && viz) note = `多出 ${short(viz.hidden)} token`;
  else if (id === "fingerprint" && stats?.rounds) note = `签名 ${stats.verified}/${stats.rounds}${stats.top ? ` · ${stats.top}` : ""}`;
  else if (id === "fingerprint" && stats?.top) note = `${stats.top} (${stats.probability}%)`;
  else if (id === "ability" && stats?.total) note = `${stats.share != null ? `思考 ${stats.share}% · ` : ""}${stats.passed}/${stats.total} 题`;
  else if (id === "cache" && stats) note = `${stats.hits}/${stats.repeats} 次 · ${stats.hitRate}%`;
  return el("div", { className: "cmp-cell" }, badge(level), note && el("small", {}, note));
}

function compareSection([a, b]) {
  const rows = [
    ["综合结论", badge(a.level), badge(b.level)],
    ["调用方式", `${a.target.via === "agent" ? "Claude Code" : "直连"} · ${a.mode === "quick" ? "快速" : "完整"}`, `${b.target.via === "agent" ? "Claude Code" : "直连"} · ${b.mode === "quick" ? "快速" : "完整"}`],
    ["提示词注入", compareCell(a, "injection"), compareCell(b, "injection")],
    ["模型真伪", compareCell(a, "fingerprint"), compareCell(b, "fingerprint")],
    ["模型智商", compareCell(a, "ability"), compareCell(b, "ability")],
    ["缓存读取", compareCell(a, "cache"), compareCell(b, "cache")],
    ["平均首字 (TTFT)", msText(a.perf?.avgTtftMs), msText(b.perf?.avgTtftMs)],
    ["生成速度 (TPS)", a.perf?.avgTps != null ? `${a.perf.avgTps} tok/s` : "—", b.perf?.avgTps != null ? `${b.perf.avgTps} tok/s` : "—"],
    ["平均单次耗时", msText(a.perf?.avgMs), msText(b.perf?.avgMs)],
    ["本次检测消耗", a.usage ? `${short(a.usage.total)} tok · 约 ${money(a.usage.estUsd || 0)}` : "—", b.usage ? `${short(b.usage.total)} tok · 约 ${money(b.usage.estUsd || 0)}` : "—"],
  ];
  return el("section", { className: "section compare-panel" },
    el("header", {}, el("div", {}, el("h3", {}, "双站横向对比"), el("p", { className: "hint" }, `${day(a.createdAt)} vs ${day(b.createdAt)}`))),
    el("div", { className: "body" },
      el("div", { className: "scroll" },
        el("table", { className: "cmp-table" },
          el("thead", {}, el("tr", {},
            el("th", {}, "维度"),
            el("th", {}, el("b", {}, a.target.name), el("small", {}, ` ${a.target.model}`)),
            el("th", {}, el("b", {}, b.target.name), el("small", {}, ` ${b.target.model}`)))),
          el("tbody", {}, rows.map(([label, va, vb]) => el("tr", {}, el("td", { className: "cmp-k" }, label), el("td", {}, va), el("td", {}, vb))))))));
}

function renderHistory() {
  const count = (test) => jobs.filter((j) => j.state === "done" && test(j.level)).length;
  const bad = count((l) => l === "abnormal" || l === "suspicious");
  swap($("title"), comparePair ? `${before(comparePair[0].target.name)}vs${after(comparePair[1].target.name)}` : jobs.length ? `测过 ${jobs.length} 次` : "还没有检测记录");
  swap($("caption"), comparePair
    ? "并排对比两次检测的四项结论、首字延迟、生成速度与消耗。"
    : jobs.length ? `${bad} 次发现问题，${count((l) => l === "ok")} 次没有问题。点一条看详情，勾选两条可横向对比。` : "测完一次，结果会自动留在这里。");
  swap($("aside"), comparePair ? [
    button("导出对比", async (e) => {
      const node = e.currentTarget;
      const { path } = await api("compare", { method: "POST", body: { ids: comparePair.map((p) => p.id) } });
      swap(node, "已存到下载文件夹");
      node.title = path;
    }),
    button("退出对比", () => {
      comparePair = null;
      compareIds = [];
      renderRecords();
      renderHistory();
    }),
  ] : compareIds.length ? [
    compareIds.length === 2 && button("对比选中 (2)", openCompare, { "data-active": "" }),
    button("取消选择", () => {
      compareIds = [];
      renderRecords();
      renderHistory();
    }),
  ] : null, comparePair ? `cmp-${comparePair.map((p) => p.id).join()}` : `pick-${compareIds.join()}`);
}

function renderRecords() {
  const wanted = $("find").value.trim().toLowerCase();
  const found = jobs.filter((j) => `${j.target.name} ${j.target.model} ${j.target.host}`.toLowerCase().includes(wanted));
  const saved = Object.entries(state.baselines);
  quietly($("history-details"), JSON.stringify([found, saved, compareIds, comparePair?.map((p) => p.id), new Date().toDateString()]), () => {
    const glow = el("span", { className: "glow" });
    const runs = el("div", { className: "runs", onpointerleave: () => glow.removeAttribute("data-on") }, glow, found.map((j) => {
      const picked = compareIds.includes(j.id);
      const speed = [j.perf?.avgTtftMs != null && `首字 ${msText(j.perf.avgTtftMs)}`, j.perf?.avgTps != null && `${j.perf.avgTps} tok/s`].filter(Boolean).join(" · ");
      return el("div", { className: "run", "data-picked": picked ? "" : null, onpointerenter: (e) => {
        const first = !glow.hasAttribute("data-on");
        if (first) glow.style.transition = "none";
        glow.style.transform = `translateY(${e.currentTarget.offsetTop}px)`;
        glow.style.height = `${e.currentTarget.offsetHeight}px`;
        glow.getBoundingClientRect();
        glow.style.transition = "";
        glow.setAttribute("data-on", "");
      } },
        el("button", { type: "button", className: "open", "aria-label": `查看 ${j.target.name} ${j.target.model}`, onclick: guard(() => openRecord(j)) }),
        j.state === "done"
          ? el("button", { type: "button", className: "pick", "aria-pressed": String(picked), title: picked ? "取消对比勾选" : "勾选用于双站对比", onclick: () => toggleCompare(j.id) }, picked ? "已选" : "对比")
          : el("span", { className: "pick-empty" }),
        mini(j.checks),
        el("span", { className: "who" }, el("b", {}, j.target.name), el("small", {}, j.target.model)),
        el("span", { className: "how" }, `${j.target.via === "agent" ? "Claude Code" : "直连"}${j.mode === "quick" ? " · 快速" : ""}`, speed && el("small", {}, speed)),
        el("span", { className: "when" }, day(j.createdAt)),
        j.state === "running" ? el("span", { className: "badge" }, spinner(), "检测中") : j.state === "cancelled" ? el("span", { className: "badge" }, "已停止") : badge(j.level),
        j.state !== "running" && el("button", { type: "button", className: "remove", "aria-label": "删除这条记录", title: "删除", onclick: guard(() => removeRecord(j)) }, cross()));
    }));

    const baselines = el("section", { className: "section" }, el("header", {}, el("div", {}, el("h3", {}, "智商基准"))), el("div", { className: "body" },
      el("p", { className: "lead" }, saved.length ? "测同一个模型时，会和这里的基准对比。" : "常见的 Claude 型号已经内置官方数据，不用设。其他模型先用官方或可信的渠道测一次，再点“设为智商基准”，之后就能对比。"),
      saved.length > 0 && el("div", { className: "bases" }, saved.map(([id, b]) => el("div", { className: "line" }, el("b", {}, b.model), el("span", {}, `${b.passed}/${b.total}`), el("span", {}, `${b.source}，${b.via === "agent" ? "Claude Code" : "直连"}`), el("span", {}, day(b.at)), el("button", { type: "button", className: "remove", "aria-label": `删除 ${b.model} 的基准`, title: "删除", onclick: guard(async () => {
        state.baselines = await api(`baselines/${encodeURIComponent(id)}`, { method: "DELETE" });
        renderRecords();
      }) }, cross()))))));
    return [comparePair && compareSection(comparePair), found.length ? runs : el("p", { className: "empty" }, jobs.length ? "没有找到匹配的记录。" : "选好中转站，点“开始检测”就行。"), baselines];
  });
}
async function loadRecords() {
  jobs = await api("jobs");
  renderRecords();
  if (tab === "history") renderHistory();
}

/** 先拿到结果再切过去，画面只换一次。 */
async function openRecord({ id, target }) {
  const turn = ++asked;
  const next = await api(`jobs/${id}`);
  if (turn !== asked) return;
  turnTo("check", () => {
    const p = state.providers.find((provider) => provider.id === target.providerId);
    if (p) {
      fillRelays(p.keys.length < 2 ? p.id : `${p.id}\n${p.keys[0].id}`);
      fillModels(target.model);
      fillVia(`${target.via}:${target.api}`);
    }
    job = next;
  });
  poll();
}

async function removeRecord({ id }) {
  await api(`jobs/${id}`, { method: "DELETE" });
  jobs = jobs.filter((j) => j.id !== id);
  compareIds = compareIds.filter((x) => x !== id);
  if (comparePair?.some((p) => p.id === id)) comparePair = null;
  if (job?.id === id) job = null;
  renderRecords();
  renderHistory();
}

/* 切换页面 */
/**
 * 三页的内容都提前画好，切换时在同一帧里全部换掉，再很快地淡进来。
 * 除了竖线会从旧的样子变成新的样子，其他东西都不移动，页面也不会先塌再撑开。
 */
function turnTo(next, prepare = () => {}) {
  const from = tab;
  atOnce(() => {
    tab = next;
    for (const [name, bar] of Object.entries(TABS)) {
      $(`tab-${name}`).setAttribute("aria-selected", String(name === tab));
      $(bar).hidden = $(`${name}-details`).hidden = name !== tab;
    }
    $("main").setAttribute("aria-labelledby", `tab-${tab}`);
    $("plot").hidden = $("columns").hidden = tab === "history";
    moveThumb();
    prepare();
    if (tab === "check") renderCheck(4);
    else if (tab === "usage") renderUsage(4);
    else {
      stage.rest();
      renderHistory();
    }
  });
  if (from !== tab) soften([$("title"), $("caption"), $("aside"), $("legend"), $("columns"), $(`${tab}-details`), $(TABS[tab]).firstElementChild]);
}
function moveThumb() {
  const on = $(`tab-${tab}`);
  const thumb = document.querySelector(".thumb");
  thumb.style.width = `${on.offsetWidth}px`;
  thumb.style.transform = `translateX(${on.offsetLeft}px)`;
}

/** 取这一页最新的数据。先显示已有的，取到了再更新有变化的地方。 */
const reload = (name) => (name === "usage" ? loadUsage() : name === "history" ? loadRecords() : null);
async function show(next) {
  if (next !== tab) turnTo(next);
  await reload(next);
}

function render(stagger = 0) {
  if (tab === "check") renderCheck(stagger);
}

const stage = createStage($("plot"), { onPick: (i) => tab === "check" && job && jumpTo(`${job.id}-${slots[i].check}`) });
for (const name of Object.keys(TABS)) {
  $(`tab-${name}`).addEventListener("click", guard(() => show(name)));
  // 指针刚移上去就开始取，等点下去时多半已经是新的了。
  $(`tab-${name}`).addEventListener("pointerenter", () => name !== tab && reload(name)?.catch(() => {}));
}
document.querySelector(".seg").addEventListener("keydown", (event) => {
  const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
  if (!step) return;
  const names = Object.keys(TABS);
  const next = names[(names.indexOf(tab) + step + 3) % 3];
  $(`tab-${next}`).focus();
  guard(() => show(next))();
});
$("bar").addEventListener("submit", (event) => {
  event.preventDefault();
  start();
});
$("baseUrl").addEventListener("change", latest);
$("find").addEventListener("input", renderRecords);
// 只在宽度变化时重新对齐，高度变化不用管。
let laidOut = 0;
new ResizeObserver(([{ contentRect }]) => {
  if (!contentRect.width || contentRect.width === laidOut) return;
  laidOut = contentRect.width;
  requestAnimationFrame(() => {
    moveThumb();
    if (state.checks.length) render();
  });
}).observe($("columns"));
setInterval(() => {
  if (tab === "usage" && !document.hidden) loadUsage().catch(showError);
}, 30_000);

guard(async () => {
  [state, jobs] = await Promise.all([api("state"), api("jobs")]);
  slots = state.checks.flatMap((c, g) => c.labels.map((_, k) => ({ check: c.id, g, k })));
  narrowAxis = state.checks.map((c) => ({ at: slots.findIndex((s) => s.check === c.id), label: SHORT[c.id], align: "left" }));
  picks = new Set(state.checks.map((c) => c.id));
  fillChecks();
  document.documentElement.setAttribute("data-ready", "");
  moveThumb();
  // 优先看从菜单点进来的，其次是最近测过的，再其次是第一个中转站。
  const recent = jobs.find((j) => state.providers.some((p) => p.id === j.target.providerId));
  const first = query.get("provider") || recent?.target.providerId || state.providers.find((p) => p.relay && !p.off)?.id;
  if (query.get("provider")) await fromMenu(first);
  else await choose(first, recent?.target.model);
  models = await api("models").catch(() => ({})); // 网关没开也不影响检测
  if (providerNow() && job?.state !== "running") {
    const old = model.value;
    fillModels(guessed ? undefined : old);
    if (!job || model.value !== old) await latest();
  }
  // 另外两页先在后台画好。网关没开时用量取不到，等用户点过去再报错。
  renderRecords();
  await loadUsage().catch(() => {});
})();
