// 把中转站晦涩的英文报错翻译成中文人话，并给出直接可执行的排查建议。

export const DEFAULT_RELAY = {
  name: "Lyn-Relay",
  host: "api.lyn-relay.win",
  origin: "https://api.lyn-relay.win",
  poolUrl: "https://api.lyn-relay.win/quota",
  rechargeUrl: "https://api.lyn-relay.win/purchase",
  currency: "CNY",
};

export const isDefaultRelayHost = (host = "") => String(host).toLowerCase() === DEFAULT_RELAY.host;

/** 中转站还在，只是没有渠道或账号能接这个型号。各家中转站程序各有各的说法，多半回 503。 */
const NO_CHANNEL = /可用的?渠道|(无|没有)可用的?账[号户]|available channel for model|no available (\w+ ){0,3}(account|provider)/i;
/** 型号名、分组名里常有 codex、claude-code，“Codex with a ChatGPT account”说的是账号，都不是在说客户端，先去掉。 */
const unnamed = (text) => text.replace(/[\w.-]{1,40}-codex|codex-mini|codex with (a )?chatgpt|(分组|group)[^\w一-龥]{0,3}[\w-]{0,30}(claude[ -]?code|codex)|(claude[ -]?code|codex)[\w-]{0,30}[^\w一-龥]{0,3}分组/gi, "");
/** 明说了只许 Claude Code 用。 */
const claudeOnly = (text) => /(\bonly\b|restricted to|仅|只).{0,40}claude[ -]?code/i.test(unnamed(text));
/**
 * 中转站只让特定客户端用。sub2api 里只许 Claude Code 的分组，回的是 503 加一句 No available accounts，原因写在后面，所以先看有没有明说。
 * 没明说的，没有渠道和网页都不算：分组名、站名里就可能有 Claude Code。
 */
export const clientOnly = (text) => claudeOnly(text) || (!NO_CHANNEL.test(text) && !/<html|<!doctype/i.test(text) && /claude[ -]?code|codex|client.{0,20}(not allowed|restricted)|仅(限|支持)|客户端/i.test(unnamed(text)));
/** 只提到 Codex，没提 Claude Code。 */
const CODEX = /^(?!.*claude[ -]?code).*codex/s;
/** 明说了没有这个型号。官方的说法只有一句“model: 型号名”。 */
const NO_MODEL = /model.{0,60}(not.found|does not exist|unsupported)|model (not exist|is not supported|\S+ is not (supported|configured))|(unsupported|invalid|not a valid|not found the) model|no endpoints found for|404：model:|模型.{0,60}不存在|(不支持|不存在|无效|未配置)(该|此|的|这个)?模型/;
/** 明说了这个地址下面没有接口，或者回来的是一个网页。 */
const NO_ROUTE = /invalid url|无效的 ?url|cannot post|404 page not found|route .{0,80}not found|<html|<!doctype|an html page|返回的是一个网页/;
/** 余额用完了。new-api、one-api、sub2api 都回 403，要和没有权限的 403 分开。 */
const NO_MONEY = /insufficient.{0,20}(balance|quota|credit|fund)|quota is (not enough|insufficient)|not enough quota|(余额|额度)不足|预扣费|欠费/;
const ADDRESS = "地址一般只填到域名，不要带 /console 这类网页路径";
const MODEL = "请核对模型名称拼写，或在「模型」下拉框里选择该中转站实际提供的型号";

/**
 * 根据报错原文、HTTP 状态码与上下文，返回中文人话诊断；认不出时返回 null。
 * works：同一次检测里已经有请求成功过，说明地址没有填错。
 * @returns {{ title: string, advice: string, actionLabel?: string, actionUrl?: string } | null}
 */
export function diagnoseError(message = "", { status = 0, host = "", via = "", works = false } = {}) {
  const raw = String(message || "");
  const text = raw.toLowerCase();
  const code = Number(status) || Number(raw.match(/\bHTTP\s*(\d{3})\b/i)?.[1]) || 0;
  const mark = code >= 400 ? `（${code}）` : "";
  const isLyn = isDefaultRelayHost(host);

  // 参考库是插件自己去下载的，没下载到和中转站无关。
  if (raw.includes("指纹参考库下载失败")) return null;

  if (code === 401 || /invalid.{0,12}(api.?key|token|key)|unauthorized|认证失败|密钥无效/.test(text)) {
    return {
      title: "密钥无效或已被停用（401）",
      advice: "请检查 API Key 是否完整复制、是否已过期或在后台被禁用，重新核对后再测。",
    };
  }

  if (
    ((code === 429 || code === 402) && /balance|credit|insufficient|quota|billing|reserv|预扣|余额|欠费|额度不足/.test(text))
    || (code === 403 && NO_MONEY.test(text))
  ) {
    return {
      title: "余额不足或触发并发预扣门槛",
      advice: "单次请求并发预扣或剩余额度不足，建议先降低并发或补充余额后再试。",
      ...(isLyn ? { actionLabel: "前往充值", actionUrl: DEFAULT_RELAY.rechargeUrl } : {}),
    };
  }

  // 只许 Codex 用的不算，换成 Claude Code 也没用。
  if (claudeOnly(text) || (code === 403 && clientOnly(text) && !CODEX.test(text))) {
    return {
      title: `仅允许官方 Claude Code 客户端${mark}`,
      advice: via === "direct"
        ? "该分组开启了客户端校验，请将上方「调用方式」切换为「Claude Code」；在 Magpie 使用时请确认开启了 UA 透传（passthrough）。"
        : "中转站校验未通过，请确认使用的是官方 Claude Code 且未被本地代理改写 User-Agent。",
    };
  }

  if (code === 403 || /forbidden|access denied|banned|封禁/.test(text)) {
    return {
      title: "请求被中转站拒绝（403）",
      advice: "可能是当前分组权限不足、IP 被风控拦截或账号受限，建议先检查账号状态或切换网络节点。",
    };
  }

  // 要排在限流和网关前面：分组常叫“高并发”，状态码又多半是 503。
  if (code !== 429 && NO_CHANNEL.test(text)) {
    return {
      title: `现在没有渠道能提供这个型号${mark}`,
      advice: `${MODEL}。名字没错的话，可能是密钥所在的分组没有开通它，也可能是上游账号暂时都用不了，可以换个分组，或过几分钟再测。`,
    };
  }

  // rpm、tpm 要单独成词，不然 HttpMessage、HttpMethod 这样的程序名也会对上。
  if (code === 429 || /rate.?limit|too many requests|concurrency|(?<![a-z])[rt]pm(?![a-z])|限流|并发/.test(text)) {
    return {
      title: "触发并发或频率限制（429）",
      advice: "当前密钥并发数或上游窗口达到上限，请稍等 1–2 分钟再测，或改用「快速体检」减少并发请求。",
    };
  }

  if (code === 529 || /overloaded/.test(text)) {
    return {
      title: "上游模型服务暂时过载（529）",
      advice: "Anthropic 官方或上游号池正处高峰拥堵，通常不是配置问题，隔几分钟再测即可。",
    };
  }

  // 明说了型号不对的，回 503 也不是网关挂了。
  if (NO_MODEL.test(text) || (code === 404 && works)) {
    return {
      title: `中转站不支持当前模型名${mark}`,
      advice: `${MODEL}；也可能是密钥所在的分组没有开通它。`,
    };
  }

  // Cloudflare 出的 404、405 网页上也有它的名字，那是地址不对，不是网关挂了。
  if ([502, 503, 504, 520, 521, 522, 524, 530].includes(code) || (![404, 405].includes(code) && /bad gateway|service unavailable|cloudflare|tunnel/.test(text))) {
    return {
      title: `中转站网关或隧道暂时不可达（HTTP ${code || "5xx"}）`,
      advice: "中转站后端可能正在重启，或 Cloudflare 隧道短暂抖动，请稍候 1 分钟重试。",
    };
  }

  // 别的状态码也可能带着网页，比如内容太大的 413，那不是地址的问题。
  if (!works && (code === 405 || ([0, 200, 404].includes(code) && NO_ROUTE.test(text)))) {
    return {
      title: `中转站地址不对${mark}`,
      advice: `这个地址下面没有接口，请核对中转站地址。${ADDRESS}；中转站另有接口域名的，以它的说明为准。`,
    };
  }

  // 只剩一句 Not Found，或者被 Claude Code 统一改写成“模型可能不存在”，看不出是哪一种，两样都要核对。
  if (code === 404) {
    return {
      title: "地址或模型名对不上（404）",
      advice: `先核对中转站地址，${ADDRESS}。地址没错的话，${MODEL}。`,
    };
  }

  if (/context.?length|max_tokens|too many tokens|prompt is too long|上下文过长/.test(text)) {
    return {
      title: "输入或输出长度超出限制",
      advice: "中转站可能限制了单次 max_tokens 或上下文上限，可尝试切换接口协议或使用「快速体检」。",
    };
  }

  if (/timeout|timed out|etimedout|超过 \d+ 秒没有完成/.test(text)) {
    return {
      title: "请求超时未返回",
      advice: "中转站响应过慢或网络链路不稳定，建议检查代理节点或先用「快速体检」验证连通性。",
    };
  }

  if (/econnrefused|enotfound|econnreset|fetch failed|连接失败|连不上/.test(text)) {
    return {
      title: "无法连接到中转站地址",
      advice: "请检查中转站网址是否正确、本地 VPN/代理配置是否正常，以及目标站点是否在线。",
    };
  }

  return null;
}
