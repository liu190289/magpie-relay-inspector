import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "../lib/client.mjs";
import { DEFAULT_RELAY, diagnoseError, isDefaultRelayHost } from "../lib/diagnose.mjs";

test("默认中转站 Lyn-Relay 配置与主机识别", () => {
  assert.equal(DEFAULT_RELAY.origin, "https://api.lyn-relay.win");
  assert.equal(DEFAULT_RELAY.poolUrl, "https://api.lyn-relay.win/quota");
  assert.equal(DEFAULT_RELAY.rechargeUrl, "https://api.lyn-relay.win/purchase");
  assert.equal(isDefaultRelayHost("api.lyn-relay.win"), true);
  assert.equal(isDefaultRelayHost("API.LYN-RELAY.WIN"), true);
  assert.equal(isDefaultRelayHost("api.example.com"), false);
});

test("报错翻译官：覆盖常见中转站英文错误并翻译为中文人话与建议", () => {
  const k401 = diagnoseError("HTTP 401：invalid api key", { status: 401 });
  assert.match(k401.title, /密钥无效/);

  const c403 = diagnoseError("HTTP 403：This group only allows Claude Code clients", { status: 403, via: "direct" });
  assert.match(c403.title, /仅允许官方 Claude Code/);
  assert.match(c403.advice, /Claude Code/);

  const balLyn = diagnoseError("HTTP 429：Insufficient balance for inflight reservation", { status: 429, host: "api.lyn-relay.win" });
  assert.match(balLyn.title, /余额不足|并发预扣/);
  assert.equal(balLyn.actionUrl, "https://api.lyn-relay.win/purchase");

  const balOther = diagnoseError("HTTP 429：Insufficient balance", { status: 429, host: "other.example.com" });
  assert.match(balOther.title, /余额不足/);
  assert.equal(balOther.actionUrl, undefined);

  const rate429 = diagnoseError("HTTP 429：Concurrency limit exceeded", { status: 429 });
  assert.match(rate429.title, /并发或频率限制/);

  const cf530 = diagnoseError("HTTP 530：Cloudflare tunnel unreachable", { status: 530 });
  assert.match(cf530.title, /530/);

  const o529 = diagnoseError("HTTP 529：overloaded_error", { status: 529 });
  assert.match(o529.title, /过载/);

  const m404 = diagnoseError("HTTP 404：model claude-xyz not found", { status: 404 });
  assert.match(m404.title, /不支持当前模型/);

  const tmo = diagnoseError("超过 60 秒没有完成");
  assert.match(tmo.title, /超时/);

  const conn = diagnoseError("连接失败：ECONNREFUSED");
  assert.match(conn.title, /无法连接/);

  assert.equal(diagnoseError("totally normal message"), null);
});

const title = (message, options) => diagnoseError(message, options)?.title ?? "";
// Claude Code 收到任何 404，都会改写成这一句。
const REWRITTEN = "There's an issue with the selected model (claude-opus-5-6). It may not exist or you may not have access to it. Run --model to pick a different model.";

test("404：地址不对、模型名不对、看不出是哪一种，说法不一样", () => {
  for (const message of ["Invalid URL (POST /console/v1/messages)", "404 page not found", "<html>\r\n<head><title>404 Not Found</title></head>", "<html><h1>404 Not Found</h1><hr><center>cloudflare</center></html>", "<!DOCTYPE html><pre>Cannot POST /console/v1/messages</pre>"]) {
    assert.equal(title(`HTTP 404：${message}`, { status: 404 }), "中转站地址不对（404）", message);
  }
  assert.equal(title("HTTP 405：<html><title>405 Not Allowed</title></html>", { status: 405 }), "中转站地址不对（405）");
  assert.equal(title("返回的是一个网页，不是接口的数据"), "中转站地址不对");
  assert.equal(title("API Error: API returned an empty or malformed response (HTTP 200). Response: content-type html, body is an HTML page, 107 bytes"), "中转站地址不对");

  for (const message of ["model: claude-opus-5-9", "The model `claude-opus-5-6-20261221` does not exist or you do not have access to it.", "模型 abc 不存在", "不支持该模型", "Not found the model abc or Permission denied", "No endpoints found for anthropic/abc.", "当前请求可用的分组中未配置模型 abc", "Model abc is not configured for any group available to this request", 'Model "abc" is not supported by any configured account in this group']) {
    assert.equal(title(`HTTP 404：${message}`, { status: 404 }), "中转站不支持当前模型名（404）", message);
  }
  for (const message of ["Model Not Exist", "The requested model 'x' is not supported.", "Unsupported model: x", "x is not a valid model ID", "/v1/messages: Invalid model name passed in model=x.", "The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT account."]) assert.equal(title(`HTTP 400：${message}`, { status: 400 }), "中转站不支持当前模型名（400）", message);
  assert.equal(title("HTTP 503：The model x does not exist", { status: 503 }), "中转站不支持当前模型名（503）", "明说了型号不对，就不是网关挂了");

  for (const message of [REWRITTEN, 'HTTP 404：{"detail":"Not Found"}', "HTTP 404：没有错误说明"]) {
    const { title, advice } = diagnoseError(message, { status: 404 });
    assert.equal(title, "地址或模型名对不上（404）", message);
    assert.match(advice, /中转站地址.*模型名称/);
    assert.match(diagnoseError(message, { status: 404, works: true }).title, /不支持当前模型/, "同一个地址刚成功过，就只剩模型名");
  }
  for (const [status, message] of [[0, "返回的是一个网页，不是接口的数据"], [200, "malformed response (HTTP 200). Response: body is an HTML page"], [405, "HTTP 405：<html><title>405 Not Allowed</title></html>"]]) {
    assert.equal(title(message, { status }).startsWith("中转站地址不对"), true, message);
    assert.equal(diagnoseError(message, { status, works: true }), null, "同一个地址刚成功过，不能怪地址");
  }
});

test("余额不足的 403 和没有权限的 403 分得开", () => {
  // 原话来自 new-api、one-api、sub2api 的代码。
  for (const message of ["用户额度不足, 剩余额度: ¥0.000000", "预扣费额度失败, 用户剩余额度: ¥0.01, 需要预扣费额度: ¥0.05", "Insufficient user quota, remaining quota: $0.00", "Not enough quota to pre-consume for this request: 0 remaining, 5 required", "user quota is not enough", "Insufficient account balance"]) assert.match(title(`HTTP 403：${message}`, { status: 403 }), /余额不足/, message);
  for (const message of ["该令牌无权访问模型 x", "insufficient permissions", "Access denied"]) assert.match(title(`HTTP 403：${message}`, { status: 403 }), /被中转站拒绝/, message);
});

test("插件自己下载参考库失败，不怪中转站", () => {
  for (const works of [true, false]) for (const why of ["HTTP 404", "fetch failed"]) assert.equal(diagnoseError(`指纹参考库下载失败：${why}`, { works }), null);
});

test("限流：RPM、TPM 单独成词才算，程序名和别的报错不会误判", () => {
  for (const message of ["Rate limit reached: 50 RPM", "limit 50rpm", "已达到RPM限制", "tpm_limit exceeded"]) assert.match(title(message), /频率限制/, message);
  for (const [status, message] of [
    [400, "org.springframework.http.converter.HttpMessageNotReadableException: Required request body is missing"],
    [415, "HttpMediaTypeNotSupportedException"],
    [500, "java.net.http.HttpMethodException"],
    [400, '"thinking.type.disabled" is not supported for this model. Use "thinking.type.adaptive" and to minimize thinking, set "output_config.effort" to "low".'],
    [413, "<html><title>413 Request Entity Too Large</title></html>"],
    [500, "<html><title>500 Internal Server Error</title></html>"],
  ]) assert.equal(diagnoseError(`HTTP ${status}：${message}`, { status }), null, message);
});

test("没有可用渠道：不说成网关挂了，也不说成限流", () => {
  // 除了最后一句，原话都来自 new-api、one-api、sub2api、claude-relay-service、claude-code-hub 的代码。
  for (const [status, message] of [
    [503, "分组 default 下模型 claude-opus-5-9 无可用渠道（distributor）"],
    [503, "获取分组 default 下模型 claude-opus-5-9 的可用渠道失败（distributor）：查询出错"],
    [500, "分组 default 下模型 claude-opus-5-6 的可用渠道不存在（retry）"],
    [503, "No available channel for model claude-opus-5-9 under group default (distributor)"],
    [503, "当前分组 高并发 下对于模型 claude-opus-5-9 无可用渠道"],
    [503, "No available accounts: no available accounts"],
    [500, "No available Claude accounts support the requested model: claude-opus-5-9"],
    [503, "No available providers"],
    [503, "当前没有可用账号，请稍后重试"],
  ]) for (const text of [`HTTP ${status}：${message}`, `API Error: ${status} ${message}. This is a server-side issue, usually temporary — try again in a moment.`]) {
    const { title, advice } = diagnoseError(text, { status });
    assert.equal(title, `现在没有渠道能提供这个型号（${status}）`, text);
    assert.match(advice, /模型名称.*分组.*过几分钟/);
  }
  assert.match(title("HTTP 429：No available accounts", { status: 429 }), /频率限制/);
  for (const message of ["Service temporarily unavailable", "<html><title>503 Service Temporarily Unavailable</title></html>"]) assert.match(title(`HTTP 503：${message}`, { status: 503 }), /网关或隧道暂时不可达/, message);
});

/** 直连一个只会报错的中转站，拿到它的报错。 */
const ask = (status, body) => createClient({ baseUrl: "http://relay.test", api: "anthropic", key: "sk-test", model: "claude-opus-5-9" }, { retryMs: 1, fetchImpl: async () => new Response(JSON.stringify(body), { status }) })
  .send({ messages: [{ role: "user", content: "hi" }] }).then(() => assert.fail("应该报错"), (error) => error);

test("claude-relay-service 把原因写在 error 旁边的 message 里，两句都要读到", async () => {
  const empty = await ask(500, { error: "Relay service error", message: "No available Claude accounts support the requested model: claude-opus-5-9" });
  assert.match(title(empty.message, empty), /现在没有渠道能提供这个型号/);
  const locked = await ask(403, { error: "Client not allowed", message: "Your client is not authorized to use this API key" });
  assert.ok(locked.blocked);
  assert.match(title(locked.message, locked), /仅允许官方 Claude Code 客户端/);
  for (const error of ["", "数据库错误"]) assert.equal((await ask(500, { error, message: "数据库错误" })).message, "HTTP 500：数据库错误", "空的不写，一样的只写一遍");
});

test("只许特定客户端用的，马上停下来，并说清楚该换成哪种", async () => {
  // 前六句原话来自 sub2api、claude-relay-service、claude-code-hub 的代码和 Anthropic 官方接口。
  for (const [status, message, expected] of [
    [503, "No available accounts: this group only allows Claude Code clients", "仅允许官方 Claude Code 客户端（503）"],
    [403, "This group is restricted to Claude Code clients (/v1/messages only)", "仅允许官方 Claude Code 客户端（403）"],
    [403, "This endpoint only accepts requests from Claude Code CLI", "仅允许官方 Claude Code 客户端（403）"],
    [400, "This credential is only authorized for use with Claude Code and cannot be used for other API requests.", "仅允许官方 Claude Code 客户端（400）"],
    [403, "This account only allows Codex official clients", "请求被中转站拒绝（403）"],
    [400, "Client not allowed (detected: unknown)", ""],
    [403, "该分组仅限 Codex 使用", "请求被中转站拒绝（403）"],
    [403, "分组 claude-code 只能用官方 Claude Code 访问", "仅允许官方 Claude Code 客户端（403）"],
    [503, "没有可用账号：该分组仅支持 Claude Code", "仅允许官方 Claude Code 客户端（503）"],
  ]) {
    const error = await ask(status, { error: { message } });
    assert.equal(error.blocked, true, message);
    assert.equal(title(error.message, error), expected, message);
  }
});

test("型号名、分组名、站名里的 codex 和 claude-code，不是在说客户端", async () => {
  // 原话大多来自 new-api 的代码和 OpenAI 官方接口。
  for (const [status, message, expected] of [
    [503, "分组 claude-code 下模型 claude-opus-5-9 无可用渠道（distributor）", "现在没有渠道能提供这个型号（503）"],
    [503, "No available channel for model gpt-5.3-codex under group codex (distributor)", "现在没有渠道能提供这个型号（503）"],
    [403, "无权访问 claude-code 分组", "请求被中转站拒绝（403）"],
    [403, "分组 vip-claude-code 已被弃用", "请求被中转站拒绝（403）"],
    [403, "No permission to access group codex", "请求被中转站拒绝（403）"],
    [503, "分组 官方codex 下模型 claude-opus-5-6 无可用渠道（distributor）", "现在没有渠道能提供这个型号（503）"],
    [429, "当前分组 codex 上游负载已饱和，请稍后再试", "触发并发或频率限制（429）"],
    [404, "The model `gpt-5.3-codex` does not exist", "中转站不支持当前模型名（404）"],
    [404, "model codex-mini-latest not found", "中转站不支持当前模型名（404）"],
    [400, "The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT account.", "中转站不支持当前模型名（400）"],
    [404, "<!DOCTYPE html><html><title>Claude Code Hub</title></html>", "中转站地址不对（404）"],
  ]) {
    const error = await ask(status, { error: { message } });
    assert.equal(error.blocked, false, message);
    assert.equal(title(error.message, error), expected, message);
  }
});

test("中转站回一大段重复的报错，不会卡住整个插件", async () => {
  const started = performance.now();
  for (const words of ["no available ", "分组 claude", "only ", "x-", "model "]) await ask(503, { error: { message: words.repeat(20_000) } });
  assert.ok(performance.now() - started < 3000, `用了 ${Math.round(performance.now() - started)} 毫秒`);
});
