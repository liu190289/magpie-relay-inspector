// 首字和生成速度怎么算。直连和 Claude Code 共用这一份，两边的数才能放在一起比。

/** 只回一两个词的请求几乎全是等待，一下子全到的内容量到的是网络。这两种都不给速度，免得拉歪平均数。 */
const MIN_TOKENS = 50;
const MIN_MS = 50;
/** 没有哪个模型写得这么快。比这还快的是攒好了一次放出来的：回答一长，光是传过来就不止 50 毫秒。 */
const MAX_TPS = 5000;

/** 中转站什么都可能发来。不是文字的当成没有，不然拿去比对时会报错，连累整个插件。 */
const word = (value) => (typeof value === "string" ? value : "");

/**
 * 这条流式事件带来了什么：think 是在思考，text 是在写正文（工具参数也算），都不是就是 null。三种协议一起认。
 * 新型号的思考默认藏着，中途可能什么都不传，所以思考块一打开就算开始；正文块打开不算，有的中转站会提前打开。
 */
function contentOf(event) {
  const type = word(event?.type);
  const delta = event?.delta;
  const some = (phase, text) => (text ? [phase, text] : null);
  if (type === "content_block_start") return /thinking/.test(word(event.content_block?.type)) ? ["think"] : null;
  if (type === "content_block_delta") return /thinking|signature/.test(word(delta?.type)) ? ["think", delta.thinking] : some("text", delta?.text || delta?.partial_json);
  if (/^response\.output_item\.(added|done)$/.test(type)) return event.item?.type === "reasoning" ? ["think"] : null;
  if (/^response\.\w+\.delta$/.test(type)) return some(/reasoning/.test(type) ? "think" : "text", delta);
  const chat = event?.choices?.[0]?.delta;
  return some("text", chat?.content || chat?.tool_calls?.[0]?.function?.arguments) ?? some("think", chat?.reasoning_content || chat?.reasoning);
}

/** 每一段里头一批字到了才开始计时，写它们的时间没有量到，要按比例扣掉。攒成几批再发的中转站因此不会偏快。 */
function rate(tokens, { ms, size, head }) {
  const counted = size ? tokens * (1 - head / size) : tokens;
  const tps = (counted / ms) * 1000;
  return counted >= MIN_TOKENS && ms >= MIN_MS && tps <= MAX_TPS ? Number(tps.toFixed(1)) : null;
}

/** think、text 是思考和正文各自的时间，all 是从头到尾，连同两者之间等第一批正文的那一段。 */
function speed(usage, { think, text, all }) {
  const { output, thinking } = usage ?? {};
  // 正文是一个字一个字来的，量得最准。藏着的思考只看得到开头和结尾，正文太短时才用它。
  if (thinking) return rate(output - thinking, text) ?? rate(thinking, think);
  // 没上报思考量，也没看到思考，token 却比字多得多：有一段思考没传过来，算不出来。
  if (think.ms < MIN_MS && output > text.size / 2) return null;
  return rate(output, all);
}

/** 边收边看流式事件，收完再读数。at 都是 performance.now() 的时刻。 */
export function stopwatch(start = performance.now()) {
  const blank = () => ({ ms: 0, size: 0, head: 0, open: 0, at: 0 });
  let last, cut, spans;
  const restart = (at) => {
    [start, last, cut, spans] = [at, null, false, { think: blank(), text: blank(), all: blank() }];
  };
  /** 接着写的，中间的时间也算；刚开始的，从 at 算起。 */
  const extend = (span, going, size, at) => {
    if (going) span.ms += at - span.at;
    else span.open = at;
    if (at === span.open) span.head += size;
    span.size += size;
    span.at = at;
  };
  restart(start);
  return {
    /** 请求到 at 才真正发出，之前的都不算。 */
    restart,
    see(event, at) {
      // 见到 message_delta 才算写完。流半路报错时，Claude Code 会不声不响改用非流式重来，用量是重来那次的，和这里的时间对不上。
      if (event?.type === "message_start") cut = true;
      if (event?.type === "message_delta") cut = false;
      const found = contentOf(event);
      if (!found) return;
      const [phase, content] = found;
      const size = Buffer.byteLength(word(content));
      extend(spans.all, last !== null, size, at);
      extend(spans[phase], last === phase, size, at);
      last = phase;
    },
    /** 首字等了几毫秒，每秒生成几个 token；量不出来的是 null。 */
    read: (usage) => ({ ttftMs: last && Math.max(0, Math.round(spans.all.open - start)), tps: cut ? null : speed(usage, spans) }),
  };
}

/** 数据一段一段地到，攒够整行再交出去，at 是这一段到达的时刻。返回还没攒够一行的有多长。 */
export function byLine(each) {
  let rest = "";
  return (text, at = performance.now()) => {
    rest += text;
    if (text.includes("\n")) {
      const lines = rest.split("\n");
      rest = lines.pop();
      for (const line of lines) each(line, at);
    }
    return rest.length;
  };
}
