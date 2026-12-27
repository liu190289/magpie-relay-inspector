"use strict";
/**
 * 一组竖线。检测页里一根是一次请求，用量页里一根是一个小时。
 * 换数据时不换图，而是让同一组线移动、伸缩到新位置；等待中的线按真实时间往上长。
 *
 * scene: { bars, place(i, width) → [x, 宽], scale, steps(top) → 参考线的值（从大到小）, unit, axis, floor, describe(i) }
 * bar:   { value, live: 开始时间, ghost: 浅色底线, style, split: 底部浅色部分的比例, tick }
 */
function createStage(plot, { onPick }) {
  const canvas = plot.querySelector("canvas");
  const tip = plot.querySelector(".tip");
  const context = canvas.getContext("2d");
  const HEAD = 34; // 顶部留给说明文字
  const FOOT = 26; // 基线下面留给坐标
  const EMPTY = { bars: [], place: () => [0, 0], scale: Math.sqrt, steps: () => [], unit: String, axis: [], floor: 1, describe: () => null };
  const bars = [];
  const rules = new Map();
  let scene = EMPTY;
  let colors = {};
  let width = 0;
  let height = 0;
  let ratio = 1;
  let hover = -1;
  let pointer = null;
  let dim = 0;
  let axisFade = 1;
  let ripple = -1e9;
  let last = 0;
  let queued = 0;
  let snap = false;
  let rested = false;

  /** 弹簧：略微欠阻尼，到位时有一点点回弹。返回还在不在动。 */
  function pull(spring, target, dt, stiffness, damping) {
    if (snap || calm.matches) {
      spring[0] = target;
      spring[1] = 0;
      return false;
    }
    for (let left = dt; left > 0; left -= 1 / 120) {
      const slice = Math.min(left, 1 / 120);
      spring[1] += (stiffness * (target - spring[0]) - damping * spring[1]) * slice;
      spring[0] += spring[1] * slice;
    }
    if (Math.abs(target - spring[0]) > 0.04 || Math.abs(spring[1]) > 0.6) return true;
    spring[0] = target;
    spring[1] = 0;
    return false;
  }
  const near = (from, to, dt, speed) => (snap || calm.matches ? to : from + (to - from) * (1 - Math.exp(-dt * speed)));

  function step(now, dt) {
    let moving = false;
    const waited = (bar) => (bar.live ? Math.max(0, now - bar.live) : 0);
    const top = 1.04 * scene.bars.reduce((most, bar) => Math.max(most, bar.value || 0, bar.ghost || 0, waited(bar)), scene.floor);
    const reach = height - HEAD - FOOT;
    const px = (value) => (value > 0 ? Math.max(3, scene.scale(value / top) * reach) : 0);

    bars.forEach((bar, i) => {
      if (now < bar.wake) {
        moving = true;
        return;
      }
      const next = scene.bars[i];
      const style = next?.style || "rest";
      if (bar.style !== style) [bar.from, bar.style, bar.mix] = [bar.style, style, 0];
      bar.mix = snap || calm.matches ? 1 : Math.min(1, bar.mix + dt / 0.28);
      const [x, w] = next ? scene.place(i, width) : [width, 0];
      // 还没测的时候，指针附近的浅色线会轻轻抬起来。
      const lift = pointer !== null && next?.ghost && !next.live ? 9 * Math.exp(-(((pointer - x - w / 2) / 24) ** 2)) : 0;
      const target = next?.live ? px(waited(next)) : next?.value ? px(next.value) : next?.tick ? 2 : 0;
      const split = next?.split || 0;
      bar.split = near(bar.split, split, dt, 9);
      const busy = [pull(bar.x, x, dt, 150, 24.5), pull(bar.w, w, dt, 150, 24.5), pull(bar.h, target, dt, 210, 21), pull(bar.ghost, px(next?.ghost) + lift, dt, 210, 21)];
      if (busy.includes(true) || next?.live || bar.mix < 1 || Math.abs(bar.split - split) > 0.002) moving = true;
    });

    const wanted = new Map();
    let above = Infinity;
    for (const value of scene.steps(top)) {
      const y = px(value);
      if (y > reach + 2 || y < 30 || above - y < 36) continue;
      wanted.set(scene.unit(value), (above = y));
    }
    for (const [label, y] of wanted) if (!rules.has(label)) rules.set(label, { y, alpha: 0 });
    for (const [label, rule] of rules) {
      const y = wanted.get(label);
      rule.alpha = near(rule.alpha, y === undefined ? 0 : 1, dt, 8);
      if (y !== undefined) rule.y = near(rule.y, y, dt, 10);
      if (y === undefined && rule.alpha < 0.02) rules.delete(label);
      else if (Math.abs(rule.alpha - (y === undefined ? 0 : 1)) > 0.01 || Math.abs(rule.y - (y ?? rule.y)) > 0.2) moving = true;
    }

    const wantedDim = hover >= 0 && scene.bars[hover]?.value ? 1 : 0;
    dim = near(dim, wantedDim, dt, 16);
    axisFade = near(axisFade, 1, dt, 7);
    snap = false;
    return moving || Math.abs(dim - wantedDim) > 0.01 || axisFade < 0.99 || now - ripple < 1200;
  }

  /** 顶部圆角、底部贴着基线的一根线。 */
  function column(x, base, w, h) {
    const r = Math.min(w / 2, h, 3);
    context.beginPath();
    context.roundRect(x, base - h, w, h, [r, r, 0, 0]);
  }

  function paint(style, x, base, w, h, split) {
    if (style === "miss") {
      context.strokeStyle = colors.hollow;
      context.lineWidth = 1.25;
      column(x + 0.625, base, w - 1.25, Math.max(1, h - 0.625));
      context.stroke();
      return;
    }
    if (style === "suspicious" || style === "unknown") {
      context.save();
      column(x, base, w, h);
      context.clip();
      context.fillStyle = style === "unknown" ? colors.muted : colors.signal;
      for (let y = base - 5; y > base - h - 5; y -= 7) context.fillRect(x, y, w, 5);
      context.restore();
      return;
    }
    context.fillStyle = { now: colors.accent, abnormal: colors.signal, rest: colors.rest }[style] || colors.fg;
    const low = h * split;
    if (low >= 1) {
      const ink = context.fillStyle;
      context.fillStyle = colors.pale;
      column(x, base, w, split > 0.995 ? h : low);
      context.fill();
      if (split > 0.995) return;
      context.fillStyle = ink;
      column(x, base - low - 1.5, w, Math.max(2, h - low - 1.5));
    } else column(x, base, w, h);
    context.fill();
  }

  function draw(now) {
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    const base = height - FOOT;
    const crisp = (value) => Math.round(value * ratio) / ratio;
    context.font = `11px ${colors.font}`;

    context.textAlign = "right";
    for (const [label, rule] of rules) {
      const y = crisp(base - rule.y);
      context.globalAlpha = rule.alpha;
      context.fillStyle = colors.line;
      context.fillRect(0, y, width, 1);
      context.fillStyle = colors.muted;
      context.fillText(label, width, y - 6);
    }

    bars.forEach((bar, i) => {
      const x = crisp(bar.x[0]);
      const w = Math.max(0, bar.w[0]);
      if (w < 0.5) return;
      const wave = calm.matches ? 0 : 12 * Math.exp(-(((now - ripple - 90 - i * 17) / 75) ** 2));
      const fade = 1 - dim * (i === hover ? 0 : 0.68);
      const ghost = bar.ghost[0] + (bar.ghost[0] > 1 ? wave : 0);
      if (ghost > 0.5) {
        context.globalAlpha = fade;
        context.fillStyle = colors.ghost;
        column(x, base, w, crisp(ghost));
        context.fill();
      }
      const h = crisp(bar.h[0]);
      if (h < 0.5) return;
      if (bar.mix < 1) {
        // 新画法是实心时盖在旧的上面，否则旧的要一起淡出。
        context.globalAlpha = fade * (["miss", "suspicious", "unknown"].includes(bar.style) ? 1 - bar.mix : 1);
        paint(bar.from, x, base, w, h, bar.split);
      }
      context.globalAlpha = fade * bar.mix;
      paint(bar.style, x, base, w, h, bar.split);
    });

    context.globalAlpha = 1;
    context.fillStyle = colors.line;
    context.fillRect(0, base, width, 1);
    context.fillStyle = colors.muted;
    context.globalAlpha = axisFade;
    for (const { at, label, align = "center" } of scene.axis) {
      if (!bars[at]) continue;
      context.textAlign = align;
      context.fillText(label, bars[at].x[0] + (align === "center" ? bars[at].w[0] / 2 : 0), base + 18);
    }
    context.globalAlpha = 1;
  }

  function frame(now) {
    queued = 0;
    if (!width) return;
    const gap = now - last;
    last = now;
    const moving = step(now, gap > 100 ? 1 / 60 : gap / 1000);
    draw(now);
    if (hover >= 0) point(hover);
    if (moving) request();
  }
  const request = () => (queued ||= requestAnimationFrame(frame));

  function locate(x) {
    let best = -1;
    let distance = 26;
    for (let i = 0; i < scene.bars.length; i++) {
      const [left, w] = scene.place(i, width);
      const away = Math.abs(x - left - w / 2);
      if (away < distance && scene.describe(i)) [best, distance] = [i, away];
    }
    return best;
  }

  /** 提示跟着线滑动；第一次出现时直接落到位。 */
  function point(i) {
    const info = i < 0 ? null : scene.describe(i);
    hover = info ? i : -1;
    canvas.style.cursor = info && scene.bars[i].value ? "pointer" : "";
    if (!info) return tip.removeAttribute("data-on");
    if (tip.firstElementChild.textContent !== info.title) tip.firstElementChild.textContent = info.title;
    if (tip.lastElementChild.textContent !== info.note) tip.lastElementChild.textContent = info.note;
    const bar = bars[i];
    const half = tip.offsetWidth / 2;
    const x = Math.max(half, Math.min(width - half, bar.x[0] + bar.w[0] / 2));
    const y = Math.max(tip.offsetHeight - 6, height - FOOT - Math.max(bar.h[0], bar.ghost[0]) - 12);
    const fresh = !tip.hasAttribute("data-on");
    if (fresh) tip.style.transition = "none";
    tip.style.transform = `translate(${x}px, ${y}px) translate(-50%, -100%)`;
    if (!fresh) return;
    tip.getBoundingClientRect();
    tip.style.transition = "";
    tip.setAttribute("data-on", "");
  }

  canvas.addEventListener("pointermove", (event) => {
    pointer = event.offsetX;
    point(locate(pointer));
    request();
  });
  canvas.addEventListener("pointerleave", () => {
    pointer = null;
    point(-1);
    request();
  });
  canvas.addEventListener("click", (event) => {
    const i = locate(event.offsetX);
    if (i >= 0 && scene.bars[i].value) onPick(i);
  });
  canvas.addEventListener("keydown", (event) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (step) {
      event.preventDefault();
      for (let i = hover < 0 ? (step > 0 ? 0 : scene.bars.length - 1) : hover + step; scene.bars[i]; i += step) if (scene.describe(i)) return void (point(i), request());
    } else if (event.key === "Enter" && hover >= 0) onPick(hover);
    else if (event.key === "Escape") void (point(-1), request());
  });
  canvas.addEventListener("blur", () => void (point(-1), request()));

  new ResizeObserver(() => {
    if (!canvas.clientWidth || !canvas.clientHeight) return;
    if (canvas.clientWidth === width && canvas.clientHeight === height) return void request(); // 只是重新显示，画面还在
    const first = !width;
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    ratio = Math.min(3, devicePixelRatio || 1);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    // 窗口变宽变窄时跟手，不做动画；第一次只摆好横向位置，高度照常长出来。
    if (first) bars.forEach((bar, i) => scene.bars[i] && ([bar.x[0], bar.w[0]] = scene.place(i, width)));
    else snap = true;
    frame(performance.now());
  }).observe(canvas);

  function readColors() {
    const style = getComputedStyle(document.documentElement);
    colors = Object.fromEntries(["fg", "muted", "line", "accent", "signal", "ghost", "rest", "hollow", "pale", "font"].map((name) => [name, style.getPropertyValue(`--${name}`).trim()]));
    request();
  }
  document.addEventListener("themechange", readColors);
  readColors();

  return {
    /** stagger：从左到右每根线错开多少毫秒开始动。 */
    show(next, { stagger = 0, label = "" } = {}) {
      if (next.axis !== scene.axis) axisFade = 0;
      scene = { ...EMPTY, ...next };
      canvas.setAttribute("aria-label", label);
      const now = performance.now();
      while (bars.length < scene.bars.length) {
        const [x, w] = scene.place(bars.length, width);
        bars.push({ x: [x, 0], w: [w, 0], h: [0, 0], ghost: [0, 0], split: 0, style: "rest", from: "rest", mix: 1, wake: 0 });
      }
      if (rested) bars.forEach((bar, i) => {
        const [x, w] = scene.bars[i] ? scene.place(i, width) : [width, 0];
        const { split = 0, style = "rest" } = scene.bars[i] || {};
        Object.assign(bar, { x: [x, 0], w: [w, 0], h: [0, 0], ghost: [0, 0], split, style, from: style, mix: 1 });
      });
      rested = false;
      if (stagger) bars.forEach((bar, i) => (bar.wake = calm.matches ? 0 : now + i * stagger));
      request();
    },
    /** 图收起来时用：下次显示，线直接在新位置上从基线长出来。 */
    rest() {
      point(-1);
      scene = EMPTY;
      rules.clear();
      rested = true;
      for (const bar of bars) [bar.h, bar.ghost] = [[0, 0], [0, 0]];
      if (width) draw(performance.now()); // 擦掉旧画面，再显示时不会闪出来
    },
    /** 开始检测时，从左到右起一道波纹。 */
    wave() {
      ripple = performance.now();
      request();
    },
  };
}
