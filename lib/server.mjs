import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { findClaude } from "./agent.mjs";
import { createBilling, readPool } from "./billing.mjs";
import { httpUrl, listAll, listProviders, resolveOptions } from "./config.mjs";
import { DEFAULT_RELAY } from "./diagnose.mjs";
import { enableCard, toCard } from "./menubar.mjs";
import { estimate } from "./pricing.mjs";
import { OFFICIAL } from "./probes/official.mjs";
import { toCompareMarkdown, toMarkdown } from "./report.mjs";
import { CHECKS, baselineKey, createRunner } from "./runner.mjs";
import { createStore } from "./store.mjs";
import { readModels, readUsage } from "./usage.mjs";

export const APP = "magpie-relay-inspector";
const FILES = Object.fromEntries([...["parts", "stage", "report", "usage", "app"].map((name) => [`/${name}.js`, [`${name}.js`, "text/javascript"]]), ["/style.css", ["style.css", "text/css"]]]);
const asset = (name) => readFileSync(new URL(`../ui/${name}`, import.meta.url), "utf8");

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 64 * 1024) throw new ApiError(413, "请求太大");
  }
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new ApiError(400, "请求不是 JSON");
  }
}

const originOf = (value) => {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.origin : "";
  } catch {
    return "";
  }
};

export async function startService(input = {}, { probeOptions, client, billing, downloads = join(homedir(), "Downloads") } = {}) {
  const options = resolveOptions(input);
  billing ??= createBilling(options);
  const store = createStore(options.dataDir);
  const runner = createRunner({ store, configDir: options.configDir, dataDir: options.dataDir, probeOptions, claudePath: options.claudePath });
  const token = randomBytes(24).toString("hex");
  let port = options.port;

  const authorized = (req) => {
    const given = Buffer.from(String(req.headers.authorization || ""));
    const want = Buffer.from(`Bearer ${token}`);
    return given.length === want.length && timingSafeEqual(given, want);
  };
  const jobOf = (id) => runner.get(id) || (() => { throw new ApiError(404, "没有这条检测记录"); })();

  const routes = {
    "GET /api/state": () => ({
      providers: listProviders(options.configDir),
      checks: Object.entries(CHECKS).map(([id, c]) => ({
        id,
        name: c.name,
        labels: c.probe.labels,
        basic: c.probe.basic ?? c.probe.labels.length,
        quick: c.probe.plan ? c.probe.plan({ api: "anthropic", model: "claude-opus-5-6" }, { quick: true }) : c.probe.labels.length,
      })),
      official: Object.keys(OFFICIAL),
      baselines: store.baselines(),
      agent: Boolean(findClaude(options.claudePath)),
      menuBar: { enabled: store.settings().menuBar !== undefined, source: store.settings().menuBar || "" },
      pools: store.settings().pools || {},
      currencies: store.settings().currencies || {},
      defaultRelay: DEFAULT_RELAY,
    }),
    "GET /api/usage": async (_, __, url) => {
      const refresh = url.searchParams.get("refresh") === "1";
      const usage = await readUsage({ ...options, billing, pools: store.settings().pools, currencies: store.settings().currencies, refresh, wait: refresh ? 12_000 : 0 });
      // 页面上的预览和真正交给 Magpie 的文字用同一个函数生成。
      const cards = Object.fromEntries(["", "total", ...usage.rows.map((r) => r.id)].map((id) => [id, toCard(usage, id)]));
      return { ...usage, cards };
    },
    "GET /api/models": () => readModels(options),
    "GET /api/estimate": (_, __, url) => {
      const target = { model: url.searchParams.get("model") || "", api: url.searchParams.get("api") || "" };
      return { full: estimate(target), quick: estimate(target, { quick: true }) };
    },
    "GET /api/jobs": () => runner.list(),
    "POST /api/jobs": (_, body) => {
      try {
        return runner.start(body);
      } catch (error) {
        throw new ApiError(400, error.message);
      }
    },
    "GET /api/jobs/:id": (id) => jobOf(id),
    "DELETE /api/jobs/:id": (id) => {
      if (jobOf(id).state === "running") throw new ApiError(409, "请先停止检测");
      store.deleteReport(id);
      return {};
    },
    "POST /api/jobs/:id/cancel": (id) => {
      jobOf(id);
      runner.cancel(id);
      return {};
    },
    "POST /api/jobs/:id/export": (id) => {
      const job = jobOf(id);
      const name = `中转站检测-${job.target.model}-${job.id}`.replace(/[^\p{L}\p{N}._-]+/gu, "_");
      const path = join(downloads, `${name}.md`);
      writeFileSync(path, toMarkdown(job), { mode: 0o600 });
      return { path };
    },
    "POST /api/jobs/:id/baseline": (id) => {
      const job = jobOf(id);
      const stats = job.checks.find((c) => c.id === "ability")?.result?.stats;
      if (!stats?.total || !stats.output) throw new ApiError(400, "这次检测没有可以当基准的成绩");
      const baselines = { ...store.baselines(), [baselineKey(job.target.model, job.target.via)]: { via: job.target.via, passed: stats.passed, total: stats.total, thought: stats.thought, output: stats.output, source: job.target.name, model: job.target.model, at: job.createdAt } };
      store.saveBaselines(baselines);
      return baselines;
    },
    "DELETE /api/baselines/:id": (id) => {
      const { [id]: _removed, ...rest } = store.baselines();
      store.saveBaselines(rest);
      return rest;
    },
    "POST /api/pools": async (_, { provider, url }) => {
      if (!listAll(options.configDir).some((p) => p.id === provider && p.relay)) throw new ApiError(400, "请选择中转站");
      if (typeof url !== "string" || url.length > 500 || (url && !httpUrl(url))) throw new ApiError(400, "页面地址必须以 http:// 或 https:// 开头");
      if (url) await readPool(url).catch((error) => { throw new ApiError(400, error.message); });
      const { [provider]: _removed, ...rest } = store.settings().pools || {};
      const pools = url ? { ...rest, [provider]: url } : rest;
      store.saveSettings({ ...store.settings(), pools });
      return pools;
    },
    "POST /api/currencies": async (_, { provider, currency }) => {
      if (!listAll(options.configDir).some((p) => p.id === provider)) throw new ApiError(400, "请选择供应商");
      if (!["", "USD", "CNY"].includes(currency)) throw new ApiError(400, "币种只支持自动、USD 或 CNY");
      const { [provider]: _removed, ...rest } = store.settings().currencies || {};
      const currencies = currency ? { ...rest, [provider]: currency } : rest;
      store.saveSettings({ ...store.settings(), currencies });
      return currencies;
    },
    "POST /api/compare": (_, body) => {
      const ids = Array.isArray(body?.ids) ? body.ids.filter((x) => typeof x === "string") : [];
      if (ids.length !== 2 || ids[0] === ids[1]) throw new ApiError(400, "请选择两条不同的检测记录进行对比");
      const [a, b] = ids.map(jobOf);
      const md = toCompareMarkdown(a, b);
      const name = `中转站对比-${a.target.name}-vs-${b.target.name}-${a.id.slice(0, 8)}`.replace(/[^\p{L}\p{N}._-]+/gu, "_");
      const path = join(downloads, `${name}.md`);
      writeFileSync(path, md, { mode: 0o600 });
      return { path, markdown: md };
    },
    "POST /api/menubar": async (_, body) => {
      if (typeof body.source !== "string" || body.source.length > 200) throw new ApiError(400, "请选择要显示的中转站");
      if (!client) throw new ApiError(409, "请在 Magpie 里打开这个页面");
      await enableCard(client, options.configDir);
      store.saveSettings({ ...store.settings(), menuBar: body.source });
      return { enabled: true, source: body.source };
    },
  };

  async function handle(req, res) {
    // 只认本机地址，挡住 DNS 重绑定。
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) throw new ApiError(421, "不接受这个地址");
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");

    if (!url.pathname.startsWith("/api/")) {
      if (req.method !== "GET") throw new ApiError(405, "不支持");
      if (url.pathname === "/") {
        // Magpie 的沙箱页面没有同源身份，'self' 不生效，要写明具体地址。
        const sources = [...new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, originOf(url.searchParams.get("uiOrigin"))])].filter(Boolean).join(" ");
        res.setHeader("content-security-policy", `default-src 'none'; script-src ${sources}; style-src ${sources}; connect-src ${sources}; img-src data:; base-uri 'none'; form-action 'none'`);
        res.setHeader("content-type", "text/html; charset=utf-8");
        return res.end(asset("index.html").replace("{{TOKEN}}", token));
      }
      if (url.pathname === "/health") {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ app: APP }));
      }
      const file = FILES[url.pathname];
      if (!file) throw new ApiError(404, "没有这个页面");
      res.setHeader("content-type", `${file[1]}; charset=utf-8`);
      return res.end(asset(file[0]));
    }

    const origin = req.headers.origin;
    if (origin && origin !== "null" && ![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(origin)) throw new ApiError(403, "不接受这个来源");
    if (origin) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("access-control-allow-headers", "authorization, content-type");
      res.setHeader("access-control-allow-methods", "GET, POST, DELETE");
    }
    if (req.method === "OPTIONS") return res.writeHead(204).end();
    if (!authorized(req)) throw new ApiError(401, "页面已过期，请重新打开");
    const parts = url.pathname.split("/").slice(2).map(decodeURIComponent);
    const id = parts[1];
    const pattern = ["/api", parts[0], ...(id === undefined ? [] : [":id"]), ...parts.slice(2)].join("/");
    const route = routes[`${req.method} ${pattern}`];
    if (!route) throw new ApiError(404, "没有这个接口");
    const result = await route(id, req.method === "POST" ? await readBody(req) : {}, url);
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify(result));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return res.destroy();
      res.writeHead(error.status || 500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: error.message }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", (error) => reject(error.code === "EADDRINUSE" ? Object.assign(new Error(`端口 ${options.port} 已被占用，请在插件选项里修改 port`), { code: error.code }) : error));
    server.listen(options.port, "127.0.0.1", resolve);
  });
  port = server.address().port;

  return {
    port,
    token,
    close: () => {
      runner.stop();
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
