import assert from "node:assert/strict";
import { test } from "node:test";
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
