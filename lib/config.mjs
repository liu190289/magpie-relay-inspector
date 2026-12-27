import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 3519;
export const APIS = ["anthropic", "chat", "responses"];
/** 菜单栏用量在 Magpie 里的供应商 id，也是用户填的中转站保存登录记录的地方。 */
export const CARD = "relay-usage";

export function magpieDir() {
  if (process.env.XDG_CONFIG_HOME) return join(process.env.XDG_CONFIG_HOME, "magpie");
  const primary = join(homedir(), ".config", "magpie");
  if (process.platform === "win32" && !existsSync(primary) && process.env.APPDATA) {
    const winDir = join(process.env.APPDATA, "magpie");
    if (existsSync(winDir)) return winDir;
  }
  return primary;
}

export function resolveOptions(input = {}) {
  const port = input.port ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("端口必须是 0 到 65535 的整数");
  return { port, claudePath: input.claudePath, dataDir: input.dataDir || join(magpieDir(), "relay-inspector"), configDir: input.configDir || magpieDir(), gateway: input.gateway || gatewayUrl() };
}

function gatewayUrl() {
  let addr = process.env.MAGPIE_ADDR || readJson(join(magpieDir(), "gateway.json"))?.addr || "";
  addr = String(addr).replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!/^[\w.\-[\]:]*:\d+$/.test(addr)) addr = "127.0.0.1:3425";
  return `http://${addr.replace(/^(0\.0\.0\.0|\[::\])?:(\d+)$/, "127.0.0.1:$2")}`;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export const httpUrl = (value) => {
  try {
    return typeof value === "string" && /^https?:$/.test(new URL(value).protocol);
  } catch {
    return false;
  }
};

// 模型厂商自己的渠道和本机运行的服务。其余预设（包括 Magpie 的合作中转站）都是转售别家模型，不能标成官方。
const VENDORS = new Set(`anthropic openai google google-vertex azure bedrock bedrock-mantle deepseek xai meta mistral voyage groq perplexity nous typesafe
  moonshot moonshot-cn kimi-code kimi-code-cn zhipu zai minimax minimax-cn stepfun stepfun-cn xiaomi longcat teleai baidu-qianfan tencent-cloud huaweicloud volcengine
  qwen qwen-cn qwencloud qwen-token-plan bailian-token-plan alibaba-token-plan qwencloud-token-plan bailian-decision qwen-decision volcengine-decision perplexity-decision
  ollama ollama-cloud lmstudio omlx gpustack mlx-serve llamacpp strata magnitude`.split(/\s+/));
const isRelay = (raw) => !VENDORS.has(raw.preset);

const keyId = (key) => createHash("sha256").update(key).digest("hex").slice(0, 10);

function keysOf(raw) {
  const all = [{ name: raw.keyName || "默认", key: raw.key }, ...(Array.isArray(raw.keys) ? raw.keys : [])];
  const seen = new Set();
  return all
    .filter((item) => item && typeof item.key === "string" && item.key && !seen.has(item.key) && seen.add(item.key))
    .map((item, index) => ({ id: keyId(item.key), name: item.name || `密钥 ${index + 1}`, off: Boolean(item.off), key: item.key }));
}

/** 用户填的地址可以不带 https://，带不带 /v1 都行。账单接口都在根地址下。 */
export function relayOrigin(value) {
  const text = String(value ?? "").trim();
  const url = /^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  return text && httpUrl(url) ? new URL(url).origin : "";
}

/** 登录记录里填的是哪个中转站；只是占位的记录返回 null。返回值里有密钥。 */
export function filledRelay(auth) {
  const origin = relayOrigin(auth?.metadata?.baseUrl);
  if (!origin || typeof auth.key !== "string" || !auth.key) return null;
  return { id: `${CARD}:${keyId(`${origin}\n${auth.key}`)}`, name: new URL(origin).host, origin, key: auth.key };
}

/** 用户在“中转站用量”里填的中转站。twin 是 Magpie 里地址和密钥都相同的供应商，有的话就不重复算。 */
function filledRelays(configDir) {
  const saved = Object.entries(readJson(join(configDir, "plugin-auth.json")) || {}).filter(([id]) => id === CARD || id.startsWith(`${CARD}#`));
  const twin = ({ origin, key }) => rawProviders(configDir).find((raw) => !raw.off && isRelay(raw) && originsOf(raw).includes(origin) && keysOf(raw).some((k) => k.key === key))?.id;
  const found = new Map(saved.map(([, auth]) => filledRelay(auth)).filter(Boolean).map((relay) => [relay.id, relay]));
  return [...found.values()].map((relay) => ({ ...relay, twin: twin(relay) }));
}

/** 这条登录记录对应用量里的哪一行。 */
export function sourceOf(configDir, auth) {
  const relay = filledRelay(auth);
  return relay && (filledRelays(configDir).find((r) => r.id === relay.id)?.twin || relay.id);
}

export const hasFilledRelay = (configDir) => filledRelays(configDir).length > 0;

const originsOf = (raw) => [...new Set(APIS.map((api) => raw[api]).filter(httpUrl).map((url) => new URL(url).origin))];

function rawProviders(configDir) {
  const file = readJson(join(configDir, "providers.json"));
  const deleted = new Set(Array.isArray(file?.deleted) ? file.deleted : []);
  return (Array.isArray(file?.providers) ? file.providers : []).filter((p) => p?.id && !deleted.has(p.id));
}

/** 能直连检测的供应商。返回值会发给页面，绝不含密钥。 */
export function listProviders(configDir) {
  return rawProviders(configDir)
    .map((raw) => ({
      id: raw.id,
      name: raw.name || raw.id,
      off: Boolean(raw.off),
      relay: isRelay(raw),
      host: hostOf(raw),
      apis: APIS.filter((api) => httpUrl(raw[api])),
      keys: keysOf(raw).map(({ key: _secret, ...rest }) => rest),
      models: (Array.isArray(raw.models) ? raw.models : []).filter((m) => typeof m === "string"),
    }))
    .filter((p) => p.apis.length && p.keys.length);
}

/** 全部供应商（含订阅账号），只用于显示用量。 */
export function listAll(configDir) {
  const own = filledRelays(configDir).filter((r) => !r.twin).map(({ id, name }) => ({ id, name, host: name, off: false, direct: true, relay: true, rated: false, own: true }));
  return rawProviders(configDir).map((raw) => {
    const host = hostOf(raw);
    const direct = keysOf(raw).length > 0 && Boolean(host);
    const rated = [raw.topUpRate, raw.priceRate, ...Object.values(raw.keyPriceRates || {}), ...Object.values(raw.endpointPriceRates || {})].some((rate) => rate > 0);
    return { id: raw.id, name: raw.name || raw.id, host, off: Boolean(raw.off), direct, relay: direct && isRelay(raw), rated };
  }).concat(own);
}

/** 可以读账单的中转站。返回值里有密钥，只在本机服务内部用，不能发给页面。 */
export function billTargets(configDir) {
  const own = filledRelays(configDir).filter((r) => !r.twin).map(({ id, origin, key }) => ({ id, origins: [origin], keys: [key], topUpRate: 0, own: true }));
  return rawProviders(configDir)
    .filter((raw) => !raw.off && !raw.noBalanceProbe && isRelay(raw))
    .map((raw) => ({
      id: raw.id,
      origins: originsOf(raw),
      keys: keysOf(raw).filter((k) => !k.off).map((k) => k.key),
      topUpRate: raw.topUpRate > 0 ? raw.topUpRate : 0,
    }))
    .filter((p) => p.origins.length && p.keys.length)
    .concat(own);
}

function hostOf(raw) {
  const url = APIS.map((api) => raw[api]).find(httpUrl);
  return url ? new URL(url).host : "";
}

/** 发请求前才读密钥；密钥只存在于返回的对象里。 */
export function resolveTarget(configDir, target) {
  const model = String(target?.model ?? "").trim();
  if (!model || model.length > 200) throw new Error("请填写模型名称");
  if (target.manual) {
    const { baseUrl, key, api } = target.manual;
    if (!httpUrl(baseUrl)) throw new Error("中转站地址必须以 http:// 或 https:// 开头");
    if (typeof key !== "string" || !key.trim()) throw new Error("请填写密钥");
    if (/[^\x21-\x7e]/.test(key.trim())) throw new Error("密钥含有空格或非英文字符");
    if (!APIS.includes(api)) throw new Error("请选择接口协议");
    return { providerId: null, name: new URL(baseUrl).host, model, api, baseUrl: baseUrl.trim(), key: key.trim(), headers: {} };
  }
  const raw = rawProviders(configDir).find((p) => p.id === target.provider);
  if (!raw) throw new Error("Magpie 里没有这个供应商");
  const available = APIS.filter((api) => httpUrl(raw[api]));
  const api = target.api || preferredApi(model, available);
  if (!available.includes(api)) throw new Error("这个供应商没有所选的接口协议");
  const keys = keysOf(raw);
  const chosen = target.keyId ? keys.find((k) => k.id === target.keyId) : keys.find((k) => !k.off) || keys[0];
  if (!chosen) throw new Error("没有找到可用的密钥");
  const headers = Object.fromEntries(Object.entries(raw.headers || {}).filter(([, v]) => typeof v === "string"));
  return { providerId: raw.id, name: raw.name || raw.id, model, api, baseUrl: raw[api], key: chosen.key, headers };
}

/** 优先用模型的原生协议，少一层转换，结果更可信。 */
export function preferredApi(model, available) {
  const order = /claude/i.test(model) ? ["anthropic", "chat", "responses"] : ["chat", "responses", "anthropic"];
  return order.find((api) => available.includes(api)) || available[0];
}
