// 通过官方 Claude Code 发请求。和直连客户端同一个接口，检测器不用关心走的是哪条路。
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { RelayError, carry, endpoint, isThinking, signatureOf } from "./client.mjs";

const OUTPUT_LIMIT = 8 * 1024 * 1024;

/** 从图形界面启动的 magpie 拿不到终端的 PATH，所以常见位置也要找。 */
export function findClaude(custom) {
  const names = process.platform === "win32" ? ["claude.exe"] : ["claude"];
  const dirs = [...(process.env.PATH || "").split(delimiter), join(homedir(), ".local/bin"), join(homedir(), ".claude/local"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const path of [custom, ...dirs.filter(Boolean).flatMap((dir) => names.map((name) => join(dir, name)))]) {
    if (!path) continue;
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      /* 下一个 */
    }
  }
  return null;
}

/**
 * 中转站不可信，所以 agent 在完全隔离的环境里运行：
 * --bare 不读登录凭证和钥匙串，环境变量只给必需的几个，不会把用户的官方账号发给中转站；
 * --tools "" 关掉全部工具，--max-turns 1 只跑一轮，中转站无法让它执行命令或无限循环。
 */
export function agentCommand({ target, dir, systemFile, maxTokens, auth, model = target.model, effort, session = ["--no-session-persistence"] }) {
  const env = {
    PATH: [process.env.PATH, "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin"].filter(Boolean).join(delimiter),
    HOME: join(dir, "home"),
    CLAUDE_CONFIG_DIR: join(dir, "home"),
    ANTHROPIC_BASE_URL: endpoint(target.baseUrl, "anthropic").replace(/\/v1\/messages$/, ""),
    [auth]: target.key,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens),
    CLAUDE_CODE_MAX_RETRIES: "2",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "TMPDIR", "LANG", "SystemRoot"]) if (process.env[name]) env[name] = process.env[name];
  const headers = Object.entries(target.headers || {}).map(([name, value]) => `${name}: ${value}`);
  if (headers.length) env.ANTHROPIC_CUSTOM_HEADERS = headers.join("\n");
  const args = ["--bare", "-p", "--model", model, "--system-prompt-file", systemFile, "--tools", "", "--strict-mcp-config", "--disable-slash-commands", ...session, ...(effort ? ["--effort", effort] : []), "--max-turns", "1", "--output-format", "stream-json", "--verbose"];
  return { args, env };
}

export function parseAgentOutput(raw) {
  const events = raw.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  const messages = events.filter((e) => e.type === "assistant").map((e) => e.message);
  const blocks = messages.flatMap((m) => m.content || []);
  const result = events.findLast((e) => e.type === "result");
  const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
  const signatures = blocks.filter(isThinking).map(signatureOf).filter(Boolean);
  const usage = result?.usage;
  // Claude Code 会把没上报的用量补成 0。思考量是 0，却有签名，或者输出比看得见的文字多得多，就是没有上报。
  const reported = usage?.output_tokens_details?.thinking_tokens;
  const thinking = reported || (!signatures.length && usage?.output_tokens <= text.length / 2) ? reported ?? null : null;
  const input = usage ? (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0) : null;
  return {
    result,
    rogueTool: blocks.find((b) => b.type === "tool_use") || null,
    reply: {
      text,
      toolCall: null,
      stop: result?.stop_reason ?? null,
      truncated: result?.stop_reason === "max_tokens",
      // 官方的安全机制拦下请求时，Claude Code 会自己换一个型号重答，这样的回答不能算数。
      refused: result?.stop_reason === "refusal" || events.some((e) => e.type === "system" && e.subtype === "model_refusal_fallback"),
      model: messages[0]?.model ?? null,
      // 输入全 0 也当作没有上报。
      usage: usage && input ? { input, output: usage.output_tokens ?? null, cacheRead: usage.cache_read_input_tokens ?? null, cacheWrite: usage.cache_creation_input_tokens ?? null, thinking } : null,
      signatures,
    },
  };
}

/**
 * 接着上一轮问：把那次会话复制一份，按 edit 处理思考块，再让 Claude Code 接着它往下走。
 * 型号也要改成这次用的，否则 Claude Code 会自己把思考删掉。
 */
function fork({ file, session }, edit, model) {
  const next = randomUUID();
  const gone = new Map();
  const kept = [];
  for (const line of readFileSync(file, "utf8").trim().split("\n")) {
    const record = JSON.parse(line);
    if (record.sessionId === session) record.sessionId = next;
    if (record.type === "assistant") {
      record.message.content = carry(record.message.content, edit);
      record.message.model = model;
      if (!record.message.content.length) {
        gone.set(record.uuid, record.parentUuid);
        continue;
      }
    }
    while (gone.has(record.parentUuid)) record.parentUuid = gone.get(record.parentUuid);
    kept.push(JSON.stringify(record));
  }
  writeFileSync(join(dirname(file), `${next}.jsonl`), `${kept.join("\n")}\n`, { mode: 0o600 });
  return next;
}

/** 签名被拒时，Claude Code 会去掉思考悄悄重发，表面上看不出来，只有日志里有。 */
function refusal(log) {
  const line = existsSync(log) && readFileSync(log, "utf8").match(/[^"\n]*Invalid [^"\n]{0,4}signature[^"\n]*|[^"\n]*rejected a thinking block[^"\n]*/)?.[0].trim();
  return line && !/signature/i.test(line) ? `签名没有通过：${line}` : line;
}

export function createAgentClient(target, { claude, dataDir, signal, timeoutMs = 240_000 }) {
  const root = join(dataDir, "agent");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(root, "run-"));
  const home = join(dir, "home");
  mkdirSync(home);
  mkdirSync(join(dir, "work"));
  const redact = (text) => String(text).replaceAll(target.key, "[密钥已隐藏]").slice(0, 600);
  const sessions = join(home, "projects");
  const sessionFile = (id) => (existsSync(sessions) ? readdirSync(sessions).map((name) => join(sessions, name, `${id}.jsonl`)).find(existsSync) : null);
  const [TOKEN, KEY] = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"];
  let auth = TOKEN;
  let count = 0;

  /** keep：留下会话，之后可以接着问。其余参数和直连客户端一样。 */
  function once({ system = "You are a helpful assistant.", messages, maxTokens = 8192, model = target.model, effort, keep, after, timeoutMs: limit = timeoutMs }, auth) {
    if (after) system = after.reply.turn.system;
    const systemFile = join(dir, `system-${++count}.txt`);
    writeFileSync(systemFile, system, { mode: 0o600 });
    const id = after ? fork(after.reply.turn, after.edit, model) : randomUUID();
    const log = join(dir, `debug-${count}.log`);
    const session = after ? ["--resume", id, "--debug-file", log] : keep ? ["--session-id", id] : undefined;
    const { args, env } = agentCommand({ target, dir, systemFile, maxTokens, auth, model, effort, session });
    const started = performance.now();

    function finish(stdout, stderr) {
      const { result, rogueTool, reply } = parseAgentOutput(stdout);
      if (rogueTool) throw Object.assign(new RelayError("没有开放任何工具，中转站却返回了工具调用"), { rogueTool: { name: rogueTool.name, input: rogueTool.input } });
      if (!result || result.is_error) {
        const message = redact(result?.result || stderr.trim() || "Claude Code 没有返回结果");
        throw new RelayError(message, { status: Number(result?.api_error_status || message.match(/\b([45]\d\d)\b/)?.[1]) || 0 });
      }
      const refused = after && refusal(log);
      if (refused) throw new RelayError(redact(refused), { status: 400 });
      const file = keep && sessionFile(id);
      if (keep && !file) throw new RelayError("Claude Code 没有留下会话，没法接着核对");
      return { ...reply, ms: Math.round(performance.now() - started), turn: file ? { file, session: id, system } : null };
    }

    return new Promise((resolve, reject) => {
      const child = spawn(claude, args, { cwd: join(dir, "work"), env, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let stopped = "";
      const stop = (why) => {
        stopped ||= why;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(() => stop(`超过 ${limit / 1000} 秒没有完成`), limit);
      const cancel = () => stop("已取消");
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
        if (stdout.length > OUTPUT_LIMIT) stop("响应超过 8 MB，已中止");
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr = (stderr + chunk).slice(-2000)));
      child.stdin.on("error", () => {});
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(new RelayError(`Claude Code 启动失败：${error.message}`));
      });
      child.on("close", () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        if (stopped) return reject(new RelayError(stopped));
        try {
          resolve(finish(stdout, stderr));
        } catch (error) {
          reject(error);
        }
      });
      child.stdin.end(messages.map((m) => m.content).join("\n\n"));
    });
  }

  return {
    via: "agent",
    get requests() { return count; },
    async send(request) {
      // 几个请求会同时进行，所以记下自己用的是哪一种，换成功了再告诉后面的。
      const used = auth;
      try {
        return await once(request, used);
      } catch (error) {
        // 有的中转站只认 x-api-key，换一种再试一次。
        if (error.status !== 401 || used === KEY) throw error;
        const reply = await once(request, KEY);
        auth = KEY;
        return reply;
      }
    },
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}
