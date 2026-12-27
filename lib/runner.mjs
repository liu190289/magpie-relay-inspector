import { randomBytes } from "node:crypto";
import { createAgentClient, findClaude } from "./agent.mjs";
import { createClient } from "./client.mjs";
import { resolveTarget } from "./config.mjs";
import { diagnoseError } from "./diagnose.mjs";
import { canonical } from "./models.mjs";
import * as ability from "./probes/ability.mjs";
import * as cache from "./probes/cache.mjs";
import * as genuine from "./probes/genuine.mjs";
import * as injection from "./probes/injection.mjs";
import { gentle } from "./queue.mjs";
import { finding, worst } from "./verdict.mjs";

export const CHECKS = {
  injection: { name: "提示词注入", probe: injection },
  fingerprint: { name: "模型真伪", probe: genuine },
  ability: { name: "模型智商", probe: ability },
  cache: { name: "缓存读取", probe: cache },
};
const MAX_RUNNING = 3;
/** 这个目标要发几次请求。有的检测只对 Claude 做全套；快速模式会缩减轮次。 */
const planned = ({ probe }, target, opts) => probe.plan?.(target, opts) ?? probe.labels.length;

/** 参考公开价（美元 / 百万 token），用于检测前后给出大致费用估算。 */
function refPrice(model) {
  const m = canonical(model);
  if (/opus|fable|mythos/.test(m)) return { in: 15, out: 75 };
  if (/haiku/.test(m)) return { in: 0.8, out: 4 };
  if (/sonnet/.test(m)) return { in: 3, out: 15 };
  if (/deepseek|qwen|glm|kimi|minimax/.test(m)) return { in: 0.6, out: 2.4 };
  if (/gemini/.test(m)) return { in: 1.25, out: 10 };
  if (/gpt|o\d|codex/.test(m)) return { in: 2.5, out: 10 };
  return { in: 3, out: 15 };
}

/** 汇总本次检测的延迟（TTFT / TPS）与真实上报 token 消耗。 */
export function summarizeJob(job) {
  const entries = (job.checks || []).flatMap((c) => c.trace || []).filter((t) => t.ms !== null);
  const msList = entries.map((t) => t.ms).filter((n) => Number.isFinite(n) && n >= 0);
  const ttfts = entries.map((t) => t.ttftMs).filter((n) => Number.isFinite(n) && n >= 0);
  const tpsList = entries.map((t) => t.tps).filter((n) => Number.isFinite(n) && n > 0);
  const avg = (arr, digits = 0) => (arr.length ? Number((arr.reduce((s, v) => s + v, 0) / arr.length).toFixed(digits)) : null);
  const perf = { samples: msList.length, avgMs: avg(msList, 0), avgTtftMs: avg(ttfts, 0), avgTps: avg(tpsList, 1) };

  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let thinking = 0;
  let reported = 0;
  for (const t of entries) {
    if (!t.usage) continue;
    reported++;
    input += t.usage.input || 0;
    output += t.usage.output || 0;
    cacheRead += t.usage.cacheRead || 0;
    cacheWrite += t.usage.cacheWrite || 0;
    thinking += t.usage.thinking || 0;
  }
  let estUsd = null;
  if (reported > 0) {
    const p = refPrice(job.target?.model || "");
    const freshIn = Math.max(0, input - cacheRead - cacheWrite);
    const usd = (freshIn * p.in + cacheWrite * p.in * 1.25 + cacheRead * p.in * 0.1 + output * p.out) / 1e6;
    estUsd = Number(usd.toFixed(4));
  }
  const usage = reported > 0 ? { input, output, cacheRead, cacheWrite, thinking, total: input + output, estUsd } : null;
  return { perf, usage };
}

/** 有一项测不出来就不能说“正常”。智商没设基准时必然测不出来，只有它例外。 */
export function overall(checks) {
  const done = checks.filter((c) => c.result && !(c.id === "ability" && c.result.level === "unknown" && c.result.stats?.total && !c.result.viz?.baseline));
  return done.length ? worst(done.map((c) => c.result.level)) : "unknown";
}

// agent 和直连带的提示词不同，自己设的基准不能混着比。
export const baselineKey = (model, via) => `${canonical(model)}@${via}`;

/** agent 只会说 Anthropic Messages；默认给 Claude 模型用。 */
export function chooseVia(wanted, target, claude) {
  const able = Boolean(claude) && target.api === "anthropic";
  if (wanted === "agent" && !claude) throw new Error("没有找到 Claude Code，请先安装，或改用直连");
  if (wanted === "agent" && !able) throw new Error("Claude Code 需要 Anthropic Messages 接口，这个中转站没有配置");
  if (wanted === "direct" || wanted === "agent") return wanted;
  return able && /claude|opus|sonnet|haiku|fable/i.test(target.model) ? "agent" : "direct";
}

/** 给每次请求留一条记录：什么时候发的、用了多久、首字延迟/吞吐、用量和结论。页面上每根竖线就是一条记录。 */
function traced(client, trace, began, gate, targetHost = "") {
  return {
    via: client.via,
    async send(request) {
      const entry = { label: request.label ?? "", at: Date.now() - began, ms: null, ttftMs: null, tps: null, usage: null, level: null, note: "", diagnosis: null };
      trace.push(entry);
      let sent = performance.now();
      try {
        const reply = await gate(() => {
          sent = performance.now();
          return client.send(request);
        });
        entry.ttftMs = reply.ttftMs ?? null;
        entry.tps = reply.tps ?? null;
        if (reply.usage) {
          entry.usage = {
            input: reply.usage.input ?? 0,
            output: reply.usage.output ?? 0,
            cacheRead: reply.usage.cacheRead ?? 0,
            cacheWrite: reply.usage.cacheWrite ?? 0,
            thinking: reply.usage.thinking ?? 0,
          };
        }
        return Object.defineProperty(reply, "entry", { value: entry });
      } catch (error) {
        const diagnosis = error.rogueTool ? null : diagnoseError(error.message, { status: error.status, host: targetHost, via: client.via });
        Object.assign(entry, { level: error.rogueTool ? "abnormal" : "unknown", note: error.message, ...(diagnosis ? { diagnosis } : {}) });
        throw Object.defineProperty(error, "entry", { value: entry, configurable: true });
      } finally {
        entry.ms = Math.round(performance.now() - sent);
      }
    },
  };
}

export function createRunner({ store, configDir, dataDir, probeOptions = {}, claudePath }) {
  const running = new Map();
  /** 以前每次检测拿到过的签名，记录里只有摘要。官方不会再发第二次。 */
  const pastSignatures = () => new Set(store.reports().flatMap((job) => job.checks.flatMap((c) => c.result?.viz?.signatures ?? [])).map((s) => s.id));

  function start(input) {
    const wantedChecks = Array.isArray(input?.checks) ? input.checks : [];
    const checks = Object.keys(CHECKS).filter((id) => wantedChecks.includes(id));
    if (!checks.length) throw new Error("请至少选择一项检测");
    if (running.size >= MAX_RUNNING) throw new Error(`最多同时进行 ${MAX_RUNNING} 个检测`);
    const claude = findClaude(claudePath);
    const wanted = input.target?.via;
    const quick = input.mode === "quick";
    const target = resolveTarget(configDir, { ...input.target, api: wanted === "agent" && !input.target?.manual ? "anthropic" : input.target?.api });
    const via = chooseVia(wanted, target, claude);
    const now = new Date();
    const job = {
      id: `${now.toISOString().replace(/\D/g, "").slice(0, 17)}-${randomBytes(4).toString("hex")}`,
      createdAt: now.toISOString(),
      mode: quick ? "quick" : "full",
      state: "running",
      level: null,
      // 密钥只在 target 里，这里只挑能公开的字段。
      target: { providerId: target.providerId, name: target.name, host: new URL(target.baseUrl).host, model: target.model, api: target.api, via },
      checks: checks.map((id) => ({ id, name: CHECKS[id].name, state: "queued", step: "", total: planned(CHECKS[id], target, { quick }), trace: [], result: null })),
      requests: 0,
      perf: null,
      usage: null,
    };
    const controller = new AbortController();
    running.set(job.id, { job, controller });
    void execute(job, { target, via, claude, quick }, controller.signal).finally(() => running.delete(job.id));
    return job;
  }

  async function execute(job, { target, via, claude, quick = false }, signal) {
    const began = Date.parse(job.createdAt);
    const direct = createClient(target, { signal, retryMs: probeOptions.retryMs });
    const client = via === "agent" ? createAgentClient(target, { claude, dataDir, signal }) : direct;
    const gate = gentle();
    const sent = () => client.requests + (client === direct ? 0 : direct.requests);
    for (const check of job.checks) {
      if (signal.aborted || job.fatal) {
        check.state = "skipped";
        continue;
      }
      check.state = "running";
      const viaClient = traced(client, check.trace, began, gate, job.target.host);
      try {
        check.result = await CHECKS[check.id].probe.run({
          client: viaClient,
          direct: client === direct ? viaClient : traced(direct, check.trace, began, gate, job.target.host),
          target,
          dataDir,
          quick,
          baseline: check.id === "ability" ? store.baselines()[baselineKey(target.model, via)] : undefined,
          past: check.id === "fingerprint" ? pastSignatures() : undefined,
          step: (text) => {
            check.step = text;
            job.requests = sent();
          },
          expect: (total) => (check.total = total),
          ...probeOptions,
        });
        if (check.result?.level === "unknown") {
          const diag = check.trace.find((t) => t.diagnosis)?.diagnosis ?? diagnoseError(check.result.summary, { host: job.target.host, via });
          if (diag) check.result.diagnosis = diag;
        }
        check.state = "done";
      } catch (error) {
        check.state = signal.aborted ? "skipped" : "failed";
        const hint = error.status === 401 ? "密钥无效，已停止后面的检测。" : error.blocked ? "这个中转站可能只允许特定客户端使用，无法直接检测。" : "";
        const diag = error.rogueTool ? null : diagnoseError(error.message, { status: error.status, host: job.target.host, via });
        check.result = error.rogueTool
          ? { level: "abnormal", summary: "检测没有开放任何工具，中转站却让 agent 调用工具，已立即停止。", findings: [finding("abnormal", "凭空出现的工具调用", "真实使用时，这可能会在你的电脑上执行命令。", error.rogueTool)] }
          : { level: "unknown", summary: [error.message, hint].filter(Boolean).join(" "), findings: [], ...(diag ? { diagnosis: diag } : {}) };
        if (error.status === 401 || error.blocked) job.fatal = true;
      }
      check.step = "";
      job.requests = sent();
      Object.assign(job, summarizeJob(job));
    }
    client.close();
    job.state = signal.aborted ? "cancelled" : "done";
    job.level = overall(job.checks);
    job.elapsed = Date.now() - began;
    Object.assign(job, summarizeJob(job));
    delete job.fatal;
    try {
      store.saveReport(job);
    } catch (error) {
      console.error(`保存检测记录失败：${error.message}`);
    }
  }

  return {
    start,
    get(id) {
      const job = running.get(id)?.job;
      if (job) return { ...job, ...summarizeJob(job), elapsed: Date.now() - Date.parse(job.createdAt) };
      const saved = store.report(id);
      return saved ? (saved.perf ? saved : { ...saved, ...summarizeJob(saved) }) : null;
    },
    list() {
      const active = [...running.values()].map((entry) => entry.job).reverse();
      const seen = new Set(active.map((job) => job.id));
      return [...active, ...store.reports().filter((job) => !seen.has(job.id))].map((j) => {
        const meta = j.perf ? { perf: j.perf, usage: j.usage } : summarizeJob(j);
        return {
          id: j.id,
          createdAt: j.createdAt,
          mode: j.mode || "full",
          state: j.state,
          level: j.level,
          target: j.target,
          perf: meta.perf,
          usage: meta.usage,
          checks: j.checks.map((c) => ({ id: c.id, name: c.name, state: c.state, level: c.result?.level ?? null, bars: (c.trace || []).map((t) => [t.ms ?? 0, t.level]) })),
        };
      });
    },
    cancel: (id) => running.get(id)?.controller.abort(),
    stop: () => running.forEach((entry) => entry.controller.abort()),
  };
}
