"use strict";
// 页面共用的小部件。

const $ = (id) => document.getElementById(id);
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const OUT = "cubic-bezier(.22, 1, .36, 1)";
const LEVELS = { ok: "正常", unknown: "无法判断", suspicious: "可疑", abnormal: "异常" };

const token = document.querySelector('meta[name="token"]').content;
let reloading = false;
/** 插件重载或后台重启后会换发新 Token，收到 401 时自动刷新页面（8 秒冷却防死循环）。 */
function reloadOnExpiry() {
  if (reloading) return true;
  const now = Date.now();
  try {
    const last = Number(sessionStorage.getItem("relay-inspector-reloaded") || 0);
    if (now - last < 8000) return false;
    sessionStorage.setItem("relay-inspector-reloaded", String(now));
    reloading = true;
    location.reload();
    return true;
  } catch {
    const url = new URL(location.href);
    const last = Number(url.searchParams.get("_r") || 0);
    if (now - last < 8000) return false;
    reloading = true;
    url.searchParams.set("_r", String(now));
    location.replace(url.href);
    return true;
  }
}

async function api(path, { method = "GET", body } = {}) {
  let response;
  try {
    response = await fetch(`api/${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
  } catch {
    throw new Error("连不上本地服务，请确认 Magpie 正在运行");
  }
  if (response.status === 401 && reloadOnExpiry()) return new Promise(() => {});
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `本地服务返回 HTTP ${response.status}`);
  return data;
}
const showError = (error) => {
  $("error").textContent = error ? error.message : "";
  $("error").hidden = !error;
};
const guard = (fn) => async (...args) => {
  try {
    showError(null);
    await fn(...args);
  } catch (error) {
    showError(error);
  }
};

const short = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e4 ? `${(n / 1e3).toFixed(1)}K` : Math.round(n).toLocaleString("en-US"));
const money = (n, currency = "USD") => `${currency === "CNY" ? "¥" : "$"}${n.toFixed(n > 0 && n < 1 ? 3 : 2)}`;
const percent = (n) => (n === null ? "—" : `${Math.round(n * 100)}%`);
const seconds = (ms) => (ms < 9950 ? `${(ms / 1000).toFixed(1)} 秒` : ms < 60_000 ? `${Math.round(ms / 1000)} 秒` : `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`);
const msText = (ms) => (ms == null ? "—" : ms < 1000 ? `${Math.round(ms)}ms` : seconds(ms));
const clock = (iso) => new Date(iso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
const day = (iso) => (new Date(iso).toDateString() === new Date().toDateString() ? `今天 ${clock(iso)}` : new Date(iso).toLocaleString("zh-CN", { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" }));

const UNITS = { minute: "分钟", hour: "小时", day: "天", week: "周", month: "个月" };
const NAMES = { "Premium requests": "高级请求", Month: "本月", Weekly: "每周", Monthly: "每月", Credits: "积分" };
/** Magpie 给的窗口名称是英文，按它自己的中文界面翻译。 */
const spanName = (name) => NAMES[name] || String(name).replace(/\b(\d+) (minute|hour|day|week|month)s?\b/, (_, n, unit) => `${n} ${UNITS[unit]}`);
/** 今天的只写钟点，一周内的写星期，再远的写日期。 */
function resetText(iso) {
  const at = new Date(iso);
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86_400_000);
  const date = days < 1 ? "" : days === 1 ? "明天 " : days < 7 ? `周${"日一二三四五六"[at.getDay()]} ` : `${at.getMonth() + 1} 月 ${at.getDate()} 日 `;
  return `${date}${clock(iso)} 重置`;
}
function untilText(iso) {
  const minutes = Math.max(1, Math.round((new Date(iso) - Date.now()) / 60_000));
  if (minutes < 60) return `还有 ${minutes} 分钟`;
  if (minutes < 600) return `还有 ${Math.floor(minutes / 60)} 小时${minutes % 60 ? ` ${minutes % 60} 分` : ""}`;
  return minutes < 1410 ? `还有 ${Math.round(minutes / 60)} 小时` : `还有 ${Math.round(minutes / 1440)} 天`;
}

/** 子元素里可以混着数组和空值（没有就不画）。摊平后要去掉空的，不然页面上会露出“null”。 */
const solid = (children) => children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);

// 中转站返回的内容不可信：页面上一律用 textContent，不拼 HTML。
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key in node && key !== "role") node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...solid(children));
  return node;
}

const button = (text, run, props = {}) => el("button", { type: "button", className: "quiet", onclick: guard(run), ...props }, text);

function drawing(size, className, ...shapes) {
  const make = (tag, attributes) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    return node;
  };
  const root = make("svg", { viewBox: `0 0 ${size} ${size}`, width: size, height: size, class: className, "aria-hidden": "true" });
  root.append(...shapes.map(([tag, attributes]) => make(tag, attributes)));
  return root;
}
const line = (d, extra = {}) => ["path", { d, pathLength: 1, class: "stroke", ...extra }];
const chevron = () => drawing(10, "chevron", line("M2 3.5 5 6.5 8 3.5"));
const cross = () => drawing(14, "cross", line("M3.5 3.5l7 7"), line("M10.5 3.5l-7 7"));

/** 实心是有把握，虚线是没把握；红色只用来表示有问题。整个页面都是这一套画法。 */
function glyph(level) {
  const ring = ["circle", { cx: 8, cy: 8, r: 6.6, class: "ring" }];
  const shapes = {
    ok: [line("M3.4 8.4 6.6 11.5 12.6 4.9")],
    unknown: [ring, line("M6.2 6.6a1.85 1.85 0 1 1 2.6 1.7c-.5.2-.8.5-.8 1"), ["circle", { cx: 8, cy: 11.2, r: 0.75, class: "dot" }]],
    suspicious: [ring, line("M8 4.8v4"), ["circle", { cx: 8, cy: 11.1, r: 0.8, class: "dot" }]],
    abnormal: [ring, line("M5.7 5.7l4.6 4.6"), line("M10.3 5.7l-4.6 4.6")],
  };
  return drawing(16, `glyph ${level}`, ...shapes[level]);
}
const badge = (level) => el("span", { className: `badge ${level}` }, glyph(level), LEVELS[level]);
const spinner = () => drawing(14, "spinner", ["circle", { cx: 7, cy: 7, r: 5.4 }], ["path", { d: "M7 1.6A5.4 5.4 0 0 1 12.4 7" }]);

/** 切换页面时用：这里面换的内容全部一步到位，在同一帧里出现。 */
let still = false;
function atOnce(change) {
  still = true;
  try {
    change();
  } finally {
    still = false;
  }
}

/** 描线和展开的动画只在内容第一次出现时放。放完摘掉标记，以后再显示就不会重播。 */
const settling = new WeakMap();
function fresh(node) {
  if (still) return;
  clearTimeout(settling.get(node));
  node.classList.add("fresh");
  settling.set(node, setTimeout(() => node.classList.remove("fresh"), 1500));
}

/** 数字像里程表一样滚到新值，其他字符直接换。 */
function roll(node, text) {
  if (node.dataset.text === text) return;
  const first = node.dataset.text === undefined;
  if (first) node.append(el("span", { className: "sr" }), el("span", { className: "reels", "aria-hidden": "true" }));
  node.dataset.text = text;
  node.firstChild.textContent = text;
  const reels = node.lastChild;
  reels.toggleAttribute("data-still", still);
  const chars = [...text];
  while (reels.children.length > chars.length) reels.firstChild.remove();
  while (reels.children.length < chars.length) reels.prepend(el("span"));
  chars.forEach((char, i) => {
    const cell = reels.children[i];
    if (!/\d/.test(char)) return cell.replaceChildren(char);
    let strip = cell.firstElementChild;
    if (!strip) {
      strip = el("span", { className: "strip" }, [..."0123456789"].map((d) => el("span", {}, d)));
      strip.style.setProperty("--n", first || still ? char : 0);
      cell.replaceChildren(strip);
      if (!still) strip.getBoundingClientRect(); // 先落在起点，再滚过去
    }
    strip.style.transitionDelay = `${(chars.length - 1 - i) * 28}ms`;
    strip.style.setProperty("--n", char);
  });
}

/** 内容没变就不重画，正在看、正在选的地方才不会跳。 */
const quietly = (node, key, draw) => {
  if (node.dataset.of === key) return;
  node.dataset.of = key;
  node.replaceChildren(...solid(draw()));
};

/** 换文字：旧的往上淡出，新的从下面浮上来。内容没变就不动。 */
function swap(node, content, key = String(content), delay = 0) {
  if (node.dataset.key === key) return;
  const first = node.dataset.key === undefined;
  node.dataset.key = key;
  const put = () => {
    node.replaceChildren(...solid([content]));
    fresh(node);
  };
  for (const running of node.getAnimations()) running.cancel();
  if (first || still || calm.matches || document.hidden) return put();
  const out = node.animate({ opacity: [1, 0], transform: ["none", "translateY(-5px)"] }, { duration: 110, delay, easing: "ease-in", fill: "forwards" });
  out.onfinish = () => {
    if (node.dataset.key !== key) return;
    put();
    out.cancel();
    node.animate({ opacity: [0, 1], transform: ["translateY(7px)", "none"] }, { duration: 340, easing: OUT });
  };
}

const enter = (node, delay = 0) => {
  fresh(node);
  if (!still && !calm.matches && !document.hidden) node.animate({ opacity: [0, 1], transform: ["translateY(10px)", "none"] }, { duration: 480, delay, easing: OUT, fill: "backwards" });
  return node;
};

/** 刚换好的内容很快地淡进来。从第一帧起就看得见，不会闪一下空白；位置也不动。 */
function soften(nodes) {
  if (calm.matches || document.hidden) return;
  for (const node of nodes) node.animate({ opacity: [0.35, 1] }, { duration: 150, easing: "ease-out" });
}

/**
 * 下拉选择：按钮或输入框加一个列表，鼠标、方向键、回车和 Esc 都能用。
 * 选项是 { value, title, note, group, off }。multiple 可以多选。
 * typed 平时也是点选，选了带 write 的那一项才能自己输入；write 是输入时的提示。
 */
function createPicker(host, { label, onPick, typed = false, multiple = false, placeholder = "" }) {
  const uid = host.id;
  const face = typed ? el("input", { className: "value", type: "text", role: "combobox", autocomplete: "off", spellcheck: false, placeholder, readOnly: true, "aria-labelledby": `${uid}-label` }) : el("span", { className: "value" });
  const trigger = el(typed ? "div" : "button", { className: "trigger", ...(typed ? {} : { type: "button" }) }, el("span", { className: "label", id: `${uid}-label` }, label), face, chevron());
  const control = typed ? face : trigger;
  const glow = el("span", { className: "glow" });
  const list = el("div", { role: "listbox", id: `${uid}-list`, "aria-labelledby": `${uid}-label`, "aria-multiselectable": multiple ? "true" : null });
  const menu = el("div", { className: "menu" }, glow, list);
  control.setAttribute("aria-haspopup", "listbox");
  control.setAttribute("aria-expanded", "false");
  control.setAttribute("aria-controls", list.id);
  host.append(trigger, menu);

  let items = [];
  let chosen = multiple ? new Set() : "";
  let shown = [];
  let active = -1;
  let open = false;
  let filter = "";
  let writing = false;

  const isChosen = (item) => (multiple ? chosen.has(item.value) : item.value === chosen);
  const paintFace = (text) => {
    if (typed) face.value = text;
    else swap(face, text);
  };
  const faceOf = (value) => {
    const item = items.find((entry) => entry.value === value);
    return item?.face ?? item?.title ?? value ?? "";
  };

  function render() {
    const wanted = filter.trim().toLowerCase();
    shown = wanted ? items.filter((item) => `${item.title} ${item.note || ""}`.toLowerCase().includes(wanted)) : [...items];
    if (writing) shown = wanted ? shown.filter((item) => !item.write) : [];
    if (writing && wanted && !items.some((item) => item.value.toLowerCase() === wanted)) shown.unshift({ value: filter.trim(), title: `使用“${filter.trim()}”` });
    let group;
    list.replaceChildren(...shown.flatMap((item, i) => {
      const heading = item.group && item.group !== group ? [el("p", { className: "group" }, (group = item.group))] : [];
      return [...heading, el("div", { className: "option", role: "option", id: `${uid}-${i}`, "aria-selected": String(isChosen(item)), "aria-disabled": item.off ? "true" : null, onclick: () => pick(i), onpointermove: () => active !== i && point(i) },
        el("span", { className: "title" }, item.title), item.note && el("span", { className: "note" }, item.note), drawing(16, "tick", line("M3.4 8.4 6.6 11.5 12.6 4.9")))];
    }));
    host.toggleAttribute("data-empty", !shown.length);
  }

  function point(i, reveal = false) {
    active = i;
    const option = $(`${uid}-${i}`);
    glow.toggleAttribute("data-on", Boolean(option));
    if (!option) return control.removeAttribute("aria-activedescendant");
    control.setAttribute("aria-activedescendant", option.id);
    glow.style.transform = `translateY(${option.offsetTop}px)`;
    glow.style.height = `${option.offsetHeight}px`;
    if (reveal) option.scrollIntoView({ block: "nearest" });
  }

  function toggle(next) {
    if (open === next || (next && !items.length && !typed)) return;
    open = next;
    host.toggleAttribute("data-open", open);
    control.setAttribute("aria-expanded", String(open));
    if (!open) {
      const text = filter.trim();
      filter = "";
      if (!writing) return;
      writing = false;
      face.readOnly = true;
      face.placeholder = placeholder;
      return text ? commit(text) : paintFace(faceOf(chosen));
    }
    control.focus();
    render();
    glow.style.transition = "none"; // 打开时直接落在当前项上，不从上次的位置飞过来
    point(shown.findIndex(isChosen), true);
    glow.getBoundingClientRect();
    glow.style.transition = "";
  }

  function commit(value) {
    chosen = value;
    paintFace(faceOf(value));
    onPick(value);
  }

  function write(hint) {
    writing = true;
    face.readOnly = false;
    face.placeholder = hint;
    face.value = filter = "";
    face.focus();
    render();
    point(-1);
  }

  function pick(i) {
    const item = shown[i];
    if (!item || item.off) return;
    if (item.write) return write(item.write);
    if (multiple) {
      if (chosen.has(item.value)) chosen.delete(item.value);
      else chosen.add(item.value);
      $(`${uid}-${i}`).setAttribute("aria-selected", String(chosen.has(item.value)));
      return onPick(chosen);
    }
    filter = "";
    commit(item.value);
    toggle(false);
  }

  trigger.addEventListener("click", () => writing || toggle(!open));
  list.addEventListener("mousedown", (event) => event.preventDefault()); // 点列表时焦点留在控件上
  if (typed) {
    face.addEventListener("input", () => {
      filter = face.value;
      if (!open) toggle(true);
      render();
      point(shown.length ? 0 : -1);
    });
  }
  control.addEventListener("keydown", (event) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) {
      event.preventDefault();
      if (!open) return toggle(true);
      for (let i = active + step, n = 0; n < shown.length; n++, i += step) {
        const at = (i + shown.length) % shown.length;
        if (!shown[at].off) return point(at, true);
      }
    } else if (event.key === "Escape" && open) {
      event.stopPropagation();
      filter = "";
      toggle(false);
    } else if (typed && !open && ["Enter", " "].includes(event.key)) {
      event.preventDefault();
      toggle(true);
    } else if (open && (event.key === "Enter" || (event.key === " " && !writing))) {
      event.preventDefault();
      if (active >= 0) pick(active);
      else toggle(false);
    } else if (event.key === "Tab") toggle(false);
  });
  document.addEventListener("pointerdown", (event) => {
    if (open && !host.contains(event.target)) toggle(false);
  });

  return {
    get value() { return chosen; },
    /** face 是收起时显示的文字，不给就用选项的标题。 */
    set(next, value, text) {
      items = next;
      chosen = value;
      if (!writing) paintFace(text ?? faceOf(value));
      if (open) render();
    },
    say: paintFace,
    open: () => toggle(true),
  };
}

/** 证据：对象画成名称和值，一组对象画成表格，长文字放进可滚动的框里。 */
function facts(value) {
  if (value === null || value === undefined) return "没有";
  if (typeof value === "number") return value.toLocaleString("en-US");
  if (typeof value !== "object") return String(value).length > 40 || String(value).includes("\n") ? el("pre", {}, value) : String(value);
  if (!Array.isArray(value)) return el("dl", {}, Object.entries(value).map(([name, item]) => el("div", {}, el("dt", {}, name), el("dd", {}, facts(item)))));
  if (!value.every((item) => item && typeof item === "object")) return el("pre", {}, value.join("\n\n"));
  const heads = Object.keys(value[0] || {});
  return el("div", { className: "scroll" }, el("table", {}, el("thead", {}, el("tr", {}, heads.map((h) => el("th", {}, h)))), el("tbody", {}, value.map((item) => el("tr", {}, heads.map((h) => el("td", {}, facts(item[h]))))))));
}

/** 记录列表里的缩略图：和大图同一套画法。 */
function mini(checks) {
  const bars = checks.flatMap((check, i) => [...(i ? [null] : []), ...check.bars]);
  const top = Math.max(1, ...bars.map((bar) => bar?.[0] || 0));
  const root = drawing(24, "mini");
  root.setAttribute("viewBox", `0 0 ${34 * 3} 24`);
  root.setAttribute("width", 34 * 3);
  bars.forEach((bar, i) => {
    if (!bar) return;
    const height = Math.max(2, Math.sqrt(bar[0] / top) * 24);
    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    for (const [key, item] of Object.entries({ x: i * 3, y: 24 - height, width: 2, height, class: bar[1] || "ok" })) rect.setAttribute(key, item);
    root.append(rect);
  });
  return root;
}
