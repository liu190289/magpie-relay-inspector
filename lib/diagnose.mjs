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

/**
 * 根据报错原文、HTTP 状态码与上下文，返回中文人话诊断；认不出时返回 null。
 * @returns {{ title: string, advice: string, actionLabel?: string, actionUrl?: string } | null}
 */
export function diagnoseError(message = "", { status = 0, host = "", via = "" } = {}) {
  const raw = String(message || "");
  const text = raw.toLowerCase();
  const code = Number(status) || Number(raw.match(/\bHTTP\s*(\d{3})\b/i)?.[1]) || 0;
  const isLyn = isDefaultRelayHost(host);

  if (code === 401 || /invalid.{0,12}(api.?key|token|key)|unauthorized|认证失败|密钥无效/.test(text)) {
    return {
      title: "密钥无效或已被停用（401）",
      advice: "请检查 API Key 是否完整复制、是否已过期或在后台被禁用，重新核对后再测。",
    };
  }

  if (code === 403 && /claude[ -]?code|client.{0,20}(not allowed|restricted)|仅(限|支持)|客户端/.test(text)) {
    return {
      title: "仅允许官方 Claude Code 客户端（403）",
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

  if (
    (code === 429 || code === 402)
    && /balance|credit|insufficient|quota|billing|reserv|预扣|余额|欠费|额度不足/.test(text)
  ) {
    return {
      title: "余额不足或触发并发预扣门槛",
      advice: "单次请求并发预扣或剩余额度不足，建议先降低并发或补充余额后再试。",
      ...(isLyn ? { actionLabel: "前往充值", actionUrl: DEFAULT_RELAY.rechargeUrl } : {}),
    };
  }

  if (code === 429 || /rate.?limit|too many requests|concurrency|rpm|tpm|限流|并发/.test(text)) {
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

  if ([502, 503, 504, 520, 521, 522, 524, 530].includes(code) || /bad gateway|service unavailable|cloudflare|tunnel/.test(text)) {
    return {
      title: `中转站网关或隧道暂时不可达（HTTP ${code || "5xx"}）`,
      advice: "中转站后端可能正在重启，或 Cloudflare 隧道短暂抖动，请稍候 1 分钟重试。",
    };
  }

  if (code === 404 || /model.{0,24}(not found|does not exist|unsupported)|模型不存在|不支持该模型/.test(text)) {
    return {
      title: "中转站不支持当前模型名（404）",
      advice: "请核对模型名称拼写，或在「模型」下拉框里选择该中转站实际提供的型号。",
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
