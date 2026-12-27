"use strict";
// 每项检测的详情：左边是名字和结论，右边是图和逐条依据。

/** mark：在线上标出要对比的位置。 */
const row = (name, note, share, value, level = "ok", mark = null) => [
  el("span", { className: "what" }, name, note && el("small", {}, note)),
  el("span", { className: "track" }, share > 0 && el("span", { className: `fill ${level}`, style: `width:${Math.min(100, Math.max(0.6, share * 100))}%` }), mark !== null && el("i", { style: `left:${mark * 100}%` })),
  el("span", { className: "much" }, value),
];

/** 一条画布，宽度或主题变了会自己重画。 */
function ribbon(className, label, paint) {
  const canvas = el("canvas", { className, role: "img", "aria-label": label });
  const draw = () => {
    if (!canvas.clientWidth) return;
    const ratio = devicePixelRatio || 1;
    canvas.width = Math.round(canvas.clientWidth * ratio);
    canvas.height = Math.round(canvas.clientHeight * ratio);
    const context = canvas.getContext("2d");
    context.fillStyle = getComputedStyle(canvas).color;
    paint(context, canvas.width, canvas.height);
  };
  new ResizeObserver(draw).observe(canvas);
  document.addEventListener("themechange", function redraw() {
    if (canvas.isConnected) draw();
    else document.removeEventListener("themechange", redraw);
  });
  return canvas;
}

/** 模型写下的数字按 1–355 排成一条谱线，越常写的数越深。 */
function spectrum(numbers) {
  const counts = new Array(355).fill(0);
  for (const n of numbers) counts[n - 1]++;
  const most = Math.max(...counts);
  return ribbon("spectrum", `${numbers.length} 个数字的分布`, (context, width, height) => {
    const pitch = width / 355;
    const thick = Math.max(1, Math.round(pitch * 0.6));
    counts.forEach((count, i) => {
      if (!count) return;
      context.globalAlpha = 0.1 + 0.9 * (count / most) ** 1.4;
      context.fillRect(Math.round(i * pitch), 0, thick, height);
    });
  });
}

/** 签名的纹路：高矮来自签名的摘要，差一个字符，整条都会变。 */
const print = ({ id, repeated }) => ribbon(repeated ? "print abnormal" : "print", `签名 ${id.slice(0, 8)}`, (context, width, height) => {
  const pitch = width / id.length;
  const thick = Math.max(1, Math.round(pitch * 0.42));
  [...id].forEach((char, i) => {
    const tall = Math.max(thick, Math.round(((parseInt(char, 16) + 1) / 16) ** 1.35 * height));
    context.beginPath();
    context.roundRect(Math.round(i * pitch + (pitch - thick) / 2), Math.round((height - tall) / 2), thick, tall, thick / 2);
    context.fill();
  });
});

const FIGURES = {
  injection({ sent, hidden, level }) {
    return el("figure", {},
      el("div", { className: "share" }, el("span", { style: `flex-grow:${sent}` }), hidden > 0 && el("span", { className: level, style: `flex-grow:${hidden}` })),
      el("figcaption", { className: "ends" }, el("span", {}, el("b", {}, sent.toLocaleString("en-US")), "你写的 token"), el("span", {}, el("b", {}, hidden.toLocaleString("en-US")), "多出来的 token")));
  },

  fingerprint({ signatures, numbers = [], ranking = [], claimed }) {
    const said = (text, wanted) => el("span", { className: text === wanted ? "" : text === "没测成" ? "unknown" : "abnormal" }, text);
    const all = numbers.flat();
    const known = ranking.some((r) => r.name === claimed?.name);
    const share = (r) => `${(r.probability * 100).toFixed(r.probability < 0.1 ? 1 : 0)}%`;
    return [
      signatures && el("figure", {}, el("div", { className: "prints" },
        el("small", {}, "同一道题"), el("small", {}, "拿到的签名"), el("small", {}, "原样带回"), el("small", {}, "改一个字符"),
        signatures.map((s, i) => [el("span", {}, `第 ${i + 1} 次`), ...(s.id ? [print(s), said(s.same, "收下"), said(s.spoilt, "拒收")] : [el("span", { className: "blank" }, s.note), el("span", {}, "—"), el("span", {}, "—")])])),
      el("figcaption", {}, "每条纹路代表一个签名。官方每次都会重新签，所以三条应该都不一样；原样带回会收下，改掉一个字符就会拒收。")),
      all.length > 0 && el("figure", {}, spectrum(all), el("figcaption", {}, `模型随手写的 ${all.length} 个数字，从 1 排到 355，颜色越深写得越多。每个模型的偏好都不一样，这就是它的指纹。`)),
      ranking[0]?.probability != null && el("figure", {}, el("h4", {}, "和参考库比，最像谁"), el("div", { className: "rows" },
        ranking.map((r) => row(r.name, r.name === claimed?.name ? "你选的" : "", r.probability, share(r))),
        claimed && !known && row(claimed.name, `你选的，排第 ${claimed.rank}`, claimed.probability, share(claimed), "abnormal"))),
    ];
  },

  ability({ cells, by, baseline }) {
    const top = Math.max(1, ...cells.flatMap((c) => [c.value || 0, c.official || 0]));
    const names = { fail: "答错", error: "没有答完" };
    const levels = { pass: "ok", fail: "miss", error: "unknown" };
    return el("figure", {},
      el("div", { className: "rows" }, cells.map((c) => row(c.kind, names[c.state], c.value / top, c.value === null ? "—" : c.value.toLocaleString("en-US"), levels[c.state], c.official ? c.official / top : null))),
      el("figcaption", {}, `线的长度是${by === "thought" ? "思考" : "回答"}用了多少 token${cells.some((c) => c.state === "fail") ? "，空心是答错" : ""}。${baseline ? `竖线是${baseline.source}的用量${baseline.official ? `，${new Date(baseline.at).toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric" })}用官方账号测得` : ""}。` : ""}`));
  },

  cache(rows) {
    return el("figure", {}, el("div", { className: "rows" }, rows.map((r) => {
      const share = r.input && r.read ? r.read / r.input : 0;
      const wanted = r.name.startsWith("重复");
      const good = r.read === null ? "unknown" : (share >= 0.5) === wanted ? "ok" : "abnormal";
      return row(r.name, wanted ? "应该命中" : "不该命中", share, el("span", { className: good }, r.read === null || !r.input ? "没有上报" : percent(share)), good);
    })), el("figcaption", {}, "线的长度是来自缓存的输入占多少。"));
  },
};

function finding({ level, title, detail, evidence }) {
  const head = [glyph(level), el("b", {}, title), el("p", {}, detail)];
  return evidence === undefined
    ? el("div", { className: "finding" }, el("div", { className: "summary" }, head))
    : el("details", { className: "finding" }, el("summary", {}, head, chevron()), el("div", { className: "evidence" }, facts(evidence)));
}

function diagnosisBox(d) {
  return el("div", { className: "diag" },
    el("div", {}, el("b", {}, `诊断：${d.title}`), el("p", {}, d.advice)),
    d.actionUrl && el("a", { className: "quiet", href: d.actionUrl, target: "_blank", rel: "noopener noreferrer" }, d.actionLabel || "去处理"));
}

function section(job, check) {
  const { level, summary, findings, viz, diagnosis } = check.result;
  return el("section", { className: "section", id: `${job.id}-${check.id}` },
    el("header", {}, el("div", {}, el("h3", {}, check.name), badge(level))),
    el("div", { className: "body" }, el("p", { className: "lead" }, summary), diagnosis && diagnosisBox(diagnosis), viz && FIGURES[check.id](viz), findings.length > 0 && el("div", { className: "findings" }, findings.map(finding))));
}
