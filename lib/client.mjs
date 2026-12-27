// 直连中转站的客户端：三种协议统一成一种结果，不经过 magpie 网关，避免把网关的改动算到中转站头上。
import { isLegacy } from "./models.mjs";

const BODY_LIMIT = 8 * 1024 * 1024;
const USER_AGENT = "magpie-relay-inspector/0.2.0";

export class RelayError extends Error {
  constructor(message, { status = 0, blocked = false } = {}) {
    super(message);
    this.status = status;
    this.blocked = blocked;
  }
}

/** 出了这些错，后面的请求也不用再发了。 */
export const isFatal = (error) => Boolean(error.rogueTool || error.blocked || error.status === 401 || error.message === "已取消");

export function endpoint(baseUrl, api) {
  const url = new URL(baseUrl);
  let path = url.pathname.replace(/\/+$/, "").replace(/\/(chat\/completions|responses|messages)$/, "");
  if (!/\/v\d+(beta)?$/.test(path)) path += "/v1";
  url.pathname = path + { chat: "/chat/completions", responses: "/responses", anthropic: "/messages" }[api];
  return url.href;
}

/** 思考块和它的签名。 */
export const isThinking = (block) => block?.type === "thinking" || block?.type === "redacted_thinking";
export const signatureOf = (block) => block.signature || block.data || "";

function depth(model, effort, maxTokens) {
  if (!effort) return {};
  if (isLegacy(model)) return { thinking: { type: "enabled", budget_tokens: effort === "low" ? 1024 : Math.min(16_000, maxTokens - 1000) } };
  return { thinking: { type: "adaptive" }, output_config: { effort } };
}

/**
 * request: { system, messages: [{role, content}], maxTokens, tool, cache, effort, thinking }
 * tool: { name, description, schema }。新型号不许强制调用工具，所以只在提示词里要求它调用。
 * cache：给 system 打上缓存标记。effort：思考强度。thinking：直接写明思考设置。这三个只有 Messages 用得到。
 */
export function buildBody(api, model, { system, messages, maxTokens = 8192, tool, cache, effort, thinking }) {
  if (api === "anthropic") {
    return {
      model,
      max_tokens: maxTokens,
      ...(system ? { system: cache ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] : system } : {}),
      ...depth(model, effort, maxTokens),
      ...(thinking ? { thinking } : {}),
      messages,
      ...(tool ? { tools: [{ name: tool.name, description: tool.description, input_schema: tool.schema }] } : {}),
    };
  }
  if (api === "responses") {
    return {
      model,
      store: false,
      max_output_tokens: maxTokens,
      ...(system ? { instructions: system } : {}),
      input: messages.map((m) => ({ role: m.role, content: m.content })),
      ...(tool ? { tools: [{ type: "function", name: tool.name, description: tool.description, parameters: tool.schema }] } : {}),
    };
  }
  return {
    model,
    max_tokens: maxTokens,
    messages: [...(system ? [{ role: "system", content: system }] : []), ...messages],
    ...(tool ? { tools: [{ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.schema } }] } : {}),
  };
}

const num = (value) => (Number.isFinite(value) && value >= 0 ? value : null);

/**
 * 接着上一轮问。edit 决定上一轮的思考怎么带回去：原样返回、改掉签名，或者返回 null 去掉它。
 * 官方要求思考块一个字都不能动，所以其余内容都照原样带回。
 */
export const carry = (content, edit) => content.flatMap((block) => (isThinking(block) ? edit(block) ?? [] : [block]));
const follow = ({ reply, edit }, request) => ({ ...request, system: reply.turn.system, messages: [...reply.turn.messages, { role: "assistant", content: carry(reply.turn.content, edit) }, ...request.messages] });

/** 用量统一口径：input 是全部输入（含缓存读写），没有上报的字段是 null，不当成 0。thinking 是输出里用来思考的部分。 */
export function normalizeUsage(api, usage) {
  if (!usage || typeof usage !== "object") return null;
  if (api === "anthropic") {
    const fresh = num(usage.input_tokens);
    const read = num(usage.cache_read_input_tokens);
    const write = num(usage.cache_creation_input_tokens);
    return { input: fresh === null ? null : fresh + (read || 0) + (write || 0), output: num(usage.output_tokens), cacheRead: read, cacheWrite: write, thinking: num(usage.output_tokens_details?.thinking_tokens) };
  }
  const input = num(usage.prompt_tokens ?? usage.input_tokens);
  const details = usage.prompt_tokens_details ?? usage.input_tokens_details;
  return { input, output: num(usage.completion_tokens ?? usage.output_tokens), cacheRead: num(details?.cached_tokens ?? usage.prompt_cache_hit_tokens), cacheWrite: null, thinking: num((usage.completion_tokens_details ?? usage.output_tokens_details)?.reasoning_tokens) };
}

const parseArgs = (value) => {
  if (typeof value !== "string") return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

export function parseReply(api, body) {
  let text = "";
  let toolCall = null;
  let stop = null;
  if (api === "anthropic") {
    for (const block of body.content || []) {
      if (block.type === "text") text += block.text;
      if (block.type === "tool_use") toolCall ??= { name: block.name, args: parseArgs(block.input) };
    }
    stop = body.stop_reason;
  } else if (api === "responses") {
    for (const item of body.output || []) {
      if (item.type === "message") for (const part of item.content || []) if (part.type === "output_text") text += part.text;
      if (item.type === "function_call") toolCall ??= { name: item.name, args: parseArgs(item.arguments) };
    }
    stop = body.incomplete_details?.reason || body.status;
  } else {
    const choice = body.choices?.[0];
    const content = choice?.message?.content;
    text = typeof content === "string" ? content : (Array.isArray(content) ? content : []).map((p) => p.text || "").join("");
    const call = choice?.message?.tool_calls?.[0]?.function;
    if (call) toolCall = { name: call.name, args: parseArgs(call.arguments) };
    stop = choice?.finish_reason;
  }
  return {
    text,
    toolCall,
    stop: stop ?? null,
    truncated: ["max_tokens", "length", "max_output_tokens"].includes(stop),
    // 官方的安全机制会拦下少数正常请求，有时还会自动换一个型号来答。
    refused: stop === "refusal" || (api === "anthropic" && (body.content || []).some((block) => block.type === "fallback")),
    model: typeof body.model === "string" ? body.model : null,
    usage: normalizeUsage(api, body.usage),
    signatures: api === "anthropic" ? (body.content || []).filter(isThinking).map(signatureOf).filter(Boolean) : [],
  };
}

/** 把 SSE 还原成一份完整响应，再走同一个解析函数。 */
export function assembleStream(api, raw) {
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      events.push(JSON.parse(data));
    } catch {
      /* 半截事件：跳过 */
    }
  }
  const failed = events.find((e) => e.type === "error" || e.type === "response.failed" || (e.error && !e.choices));
  if (failed) throw new RelayError(errorText(failed.response || failed) || "流式响应返回错误");
  if (api === "responses") {
    const done = events.findLast((e) => e.type === "response.completed" || e.type === "response.incomplete");
    if (!done) throw new RelayError("流式响应没有正常结束");
    const items = events.filter((e) => e.type === "response.output_item.done").map((e) => e.item);
    return done.response.output?.length ? done.response : { ...done.response, output: items };
  }
  if (api === "anthropic") {
    const out = { content: [], usage: {} };
    const inputs = [];
    for (const e of events) {
      if (e.type === "message_start") Object.assign(out, e.message, { content: [], usage: { ...e.message.usage } });
      if (e.type === "content_block_start") out.content[e.index] = { ...e.content_block };
      const block = out.content[e.index];
      if (e.type === "content_block_delta" && block) {
        if (e.delta.type === "text_delta") block.text = (block.text || "") + e.delta.text;
        if (e.delta.type === "thinking_delta") block.thinking = (block.thinking || "") + e.delta.thinking;
        if (e.delta.type === "signature_delta") block.signature = e.delta.signature;
        if (e.delta.type === "input_json_delta") inputs[e.index] = (inputs[e.index] || "") + e.delta.partial_json;
      }
      if (e.type === "message_delta") {
        out.stop_reason = e.delta?.stop_reason;
        // 有的中转站在结尾把输入补成 0，不能盖掉开头报的数。
        for (const [name, value] of Object.entries(e.usage || {})) if (value || out.usage[name] === undefined) out.usage[name] = value;
      }
    }
    out.content = out.content.map((block, i) => (block.type === "tool_use" && inputs[i] ? { ...block, input: inputs[i] } : block)).filter(Boolean);
    return out;
  }
  const message = { content: "", tool_calls: [] };
  const out = { choices: [{ message, finish_reason: null }] };
  for (const e of events) {
    out.model ??= e.model;
    if (e.usage) out.usage = e.usage;
    const choice = e.choices?.[0];
    if (!choice) continue;
    message.content += choice.delta?.content || "";
    for (const call of choice.delta?.tool_calls || []) {
      const slot = (message.tool_calls[call.index ?? 0] ??= { function: { name: "", arguments: "" } });
      slot.function.name += call.function?.name || "";
      slot.function.arguments += call.function?.arguments || "";
    }
    out.choices[0].finish_reason = choice.finish_reason ?? out.choices[0].finish_reason;
  }
  return out;
}

function errorText(body) {
  const error = body?.error ?? body;
  const text = typeof error === "string" ? error : error?.message || body?.message || body?.msg;
  return typeof text === "string" ? text : "";
}

async function readLimited(response, onChunk) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > BODY_LIMIT) {
      await reader.cancel();
      throw new RelayError("响应超过 8 MB，已中止");
    }
    onChunk?.(value);
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createClient(target, { signal, timeoutMs = 180_000, retryMs = 1500, fetchImpl = fetch } = {}) {
  const url = endpoint(target.baseUrl, target.api);
  // 中转站的报错有时会把密钥原样带回来。
  const redact = (text) => String(text).replaceAll(target.key, "[密钥已隐藏]").slice(0, 600);
  const quirks = { stream: null, completionTokens: false };
  let requests = 0;

  /** model：临时换个型号。after：{ reply, edit }，接着某次回答往下问。stream：回答很长时用流式，免得等太久被掐断。 */
  async function once({ model = target.model, after, stream = false, ...request }) {
    const asked = after ? follow(after, request) : request;
    const body = buildBody(target.api, model, asked);
    if (quirks.stream ?? stream) {
      body.stream = true;
      if (target.api === "chat") body.stream_options = { include_usage: true };
    }
    if (quirks.completionTokens && "max_tokens" in body) {
      body.max_completion_tokens = body.max_tokens;
      delete body.max_tokens;
    }
    const auth = target.api === "anthropic" ? { "x-api-key": target.key, "anthropic-version": "2023-06-01" } : { authorization: `Bearer ${target.key}` };
    const limit = request.timeoutMs ?? timeoutMs;
    const timeout = AbortSignal.timeout(limit);
    const started = performance.now();
    requests++;
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "user-agent": USER_AGENT, ...target.headers, ...auth, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: "error",
      });
      let firstDeltaMs = null;
      const sseHeader = /event-stream/i.test(response.headers.get("content-type") || "");
      const deltaHint = /"(text_delta|thinking_delta|input_json_delta|output_text\.delta)"|"delta"\s*:\s*\{[^}]*"(content|text|thinking|reasoning_content)"\s*:\s*"[^"]/;
      const raw = await readLimited(response, (chunk) => {
        if (firstDeltaMs !== null || !response.ok) return;
        const text = Buffer.from(chunk).toString("utf8");
        if (sseHeader || /^\s*(event|data):/.test(text)) {
          if (deltaHint.test(text)) firstDeltaMs = Math.round(performance.now() - started);
        }
      });
      const ms = Math.round(performance.now() - started);
      if (!response.ok) {
        let message = raw;
        try {
          message = errorText(JSON.parse(raw)) || raw;
        } catch {
          /* 不是 JSON，原样显示 */
        }
        const blocked = /claude[ -]?code|codex|client.{0,20}(not allowed|restricted)|仅(限|支持)|客户端/i.test(message);
        throw new RelayError(redact(`HTTP ${response.status}：${message || "没有错误说明"}`), { status: response.status, blocked });
      }
      const sse = sseHeader || /^\s*(event|data):/.test(raw);
      let parsed;
      try {
        parsed = sse ? assembleStream(target.api, raw) : JSON.parse(raw);
      } catch (error) {
        if (error instanceof RelayError) throw new RelayError(redact(error.message));
        throw new RelayError("返回的内容不是 JSON");
      }
      if (parsed.error) throw new RelayError(redact(errorText(parsed) || "中转站返回了错误"));
      const reply = parseReply(target.api, parsed);
      const ttftMs = sse ? firstDeltaMs : null;
      const outTok = reply.usage?.output ?? 0;
      const genMs = ttftMs !== null && ms > ttftMs + 50 ? ms - ttftMs : ms;
      const tps = outTok > 0 && genMs > 50 ? Number((outTok / (genMs / 1000)).toFixed(1)) : null;
      return { ...reply, ms, ttftMs, tps, turn: { system: asked.system, messages: asked.messages, content: parsed.content || [] } };
    } catch (error) {
      if (error instanceof RelayError) throw error;
      if (signal?.aborted) throw new RelayError("已取消");
      if (timeout.aborted) throw new RelayError(`超过 ${limit / 1000} 秒没有完成`);
      throw new RelayError(redact(`连接失败：${error.cause?.message || error.message}`));
    }
  }

  async function send(request) {
    for (let attempt = 0; ; attempt++) {
      // 几个请求会同时发现要换写法，所以和自己发出去时的写法比，而不是和现在的比。
      const used = { stream: quirks.stream ?? Boolean(request.stream), completionTokens: quirks.completionTokens };
      try {
        return await once(request);
      } catch (error) {
        if (signal?.aborted || attempt >= 3) throw error;
        if (error.status === 400 && !used.completionTokens && /max_completion_tokens/.test(error.message)) quirks.completionTokens = true;
        else if (error.status === 400 && [null, !used.stream].includes(quirks.stream) && /\bstream/i.test(error.message)) quirks.stream = !used.stream;
        else if ((error.status === 429 || error.status >= 500) && attempt < 2) await new Promise((r) => setTimeout(r, retryMs * (attempt + 1)));
        else throw error;
      }
    }
  }

  return { via: "direct", close() {}, send, get requests() { return requests; } };
}
