// 官方会给每段思考签名。签名伪造不了，也改不得：原样带回去能用，改一个字符就被拒收。
// 所以同一道题问三次：每次都要拿到新的签名，而且每一个都经得起这样核对。
import { createHash, randomInt } from "node:crypto";
import { isFatal, signatureOf } from "../client.mjs";
import { STRANGER, canonical, nice, refusalIn, refusalOf } from "../models.mjs";
import { queue } from "../queue.mjs";
import { clip, finding, tag, worst } from "../verdict.mjs";

const ROUNDS = 3;
const rounds = Array.from({ length: ROUNDS }, (_, i) => i);
const ASK = rounds.map((i) => `同一道题，第 ${i + 1} 次`);
const BARE = "去掉思考，作对照";
const SAME = rounds.map((i) => `第 ${i + 1} 个签名，原样带回`);
const SPOILT = rounds.map((i) => `第 ${i + 1} 个签名，改一个字符`);
const OTHER_BARE = "换个型号，去掉思考";
const OTHER = "换个型号，带上思考";
const OFF = "要求关掉思考";
export const labels = [...ASK, BARE, ...rounds.flatMap((i) => [SAME[i], SPOILT[i]]), OTHER_BARE, OTHER, OFF];

/** 只有 Claude 的 Messages 接口会带签名。 */
export const applies = (target) => target.api === "anthropic" && /^claude-/.test(canonical(target.model));
/** 要发几次请求。老型号没有后面几项可测；快速模式只验 1 轮。 */
export const count = ({ model }, { quick = false } = {}) => {
  const n = quick ? 1 : ROUNDS;
  return n + 1 + 2 * n + (STRANGER[canonical(model)] ? 2 : 0) + (refusalOf(model) ? 1 : 0);
};

/** 要连算十几步，官方在高强度下每次都会思考。日期随机，中转站没法拿存好的回答来凑。 */
function puzzle() {
  const start = new Date(Date.UTC(randomInt(1985, 2020), randomInt(0, 12), randomInt(1, 29))).toISOString().slice(0, 10);
  return `Start with the date ${start}. Repeat this 16 times: add (3 × day of the month + month number) days to the current date. What is the final date? Use the format YYYY-MM-DD.\n\nWork it out, then end with one line in the form ANSWER: <answer>`;
}

/** 换掉签名正中间的一个字符，长度和格式都不变。 */
function spoil(block) {
  const text = signatureOf(block);
  const at = text.length >> 1;
  return { ...block, [block.signature ? "signature" : "data"]: `${text.slice(0, at)}${text[at] === "A" ? "B" : "A"}${text.slice(at + 1)}` };
}

const hash = (text) => createHash("sha256").update(text).digest("hex");
const aboutSignature = (error) => /signature|签名/i.test(error.message);
/** 没有上报思考量时，按签名长度粗略估计：实测大约是 1000 个字符，再加每 token 2.3 个字符。 */
const thoughtOf = (reply) => reply.usage?.thinking ?? Math.round(reply.signatures.reduce((sum, text) => sum + Math.max(0, text.length - 1000), 0) / 2.3);
const answerOf = (reply) => Math.max(0, (reply.usage?.output ?? 0) - thoughtOf(reply));

/** 带回去的思考有没有用上。用上时，输入会比对照多出差不多一份思考的 token。测不出来是 null。 */
function wasRead(result, bare, turn, first = turn) {
  const [got, base] = [result.reply?.usage?.input, bare?.reply?.usage?.input];
  const thought = thoughtOf(turn);
  if (got == null || base == null || thought < 100) return null;
  return got - base - (answerOf(turn) - answerOf(first)) > thought * 0.5;
}

/** seen：这次检测里别的回答带的签名。past：以前每次检测拿到过的签名，只有摘要。 */
export async function run({ client, direct = client, target, step, expect = () => {}, seen = [], past = new Set(), quick = false }) {
  const model = canonical(target.model);
  const stranger = STRANGER[model];
  const activeRounds = quick ? 1 : ROUNDS;
  const askLabels = ASK.slice(0, activeRounds);
  const attempt = (via, request, fatal = isFatal) => async () => {
    try {
      return { reply: await via.send(request) };
    } catch (error) {
      if (fatal(error)) throw error;
      return { error };
    }
  };
  // 换型号、关掉思考这几次，中转站不答应也不影响别的。
  const optional = (error) => Boolean(error.rogueTool) || error.message === "已取消";
  const user = (content) => [{ role: "user", content }];

  step(activeRounds > 1 ? `同一道题问 ${activeRounds} 次` : "快速核对签名");
  const prompt = puzzle();
  const asked = await queue(askLabels.map((label) => attempt(client, { label, messages: user(prompt), effort: "high", maxTokens: 16_000, keep: true, stream: true, timeoutMs: 600_000 })));
  const signed = asked.flatMap(({ reply }, i) => (reply?.signatures.length && !reply.refused ? [{ i, turn: reply }] : []));

  const again = (label, turn, edit, model) => attempt(client, { label, messages: user("Reply with the single word OK."), effort: "low", maxTokens: 4096, after: { reply: turn, edit }, model }, model && optional);
  const same = (block) => block;
  const none = () => null;
  const [first] = signed;
  const tasks = {
    ...(first && { bare: again(BARE, first.turn, none) }),
    ...Object.fromEntries(signed.flatMap(({ i, turn }) => [[`same${i}`, again(SAME[i], turn, same)], [`spoilt${i}`, again(SPOILT[i], turn, spoil)]])),
    ...(first && stranger && { otherBare: again(OTHER_BARE, first.turn, none, stranger), other: again(OTHER, first.turn, same, stranger) }),
    // Claude Code 会改写一部分报错，还会自己重发，所以这一次总是直连；中转站不让直连就跳过。
    ...(refusalOf(model) && { off: attempt(direct, { label: OFF, messages: user("Reply with the single word OK."), maxTokens: 1024, effort: "xhigh", thinking: { type: "disabled" } }, optional) }),
  };
  const names = Object.keys(tasks);
  expect(activeRounds + names.length);
  let done = 0;
  const results = await queue(names.map((name) => async () => {
    step(`核对签名 ${done}/${names.length}`);
    const result = await tasks[name]();
    done++;
    return result;
  }));
  const got = Object.fromEntries(names.map((name, i) => [name, results[i]]));
  return judge({ model, stranger, asked, signed, got, seen, past, activeRounds });
}

/** 一个签名的两次核对放在一起看，才知道它是不是真的。 */
function weigh(same, spoilt, read, spoiltRead) {
  if (same.error) return aboutSignature(same.error) ? "rejected" : "unsure";
  if (spoilt.error) return [400, 422].includes(spoilt.error.status) || aboutSignature(spoilt.error) ? "genuine" : "failed";
  if (spoiltRead) return "unchecked";
  // 改坏的那次没报错，但思考也没用上：是中转站被拒收以后，自己去掉思考重发的。
  return read ? "genuine" : "dropped";
}

function judge({ model, stranger, asked, signed, got, seen, past, activeRounds = ROUNDS }) {
  const first = signed[0]?.turn;
  const checks = signed.map(({ i, turn }) => {
    const [same, spoilt] = [got[`same${i}`], got[`spoilt${i}`]];
    const read = wasRead(same, got.bare, turn, first);
    const spoiltRead = wasRead(spoilt, got.bare, turn, first);
    return { i, turn, same, spoilt, read, spoiltRead, kind: weigh(same, spoilt, read, spoiltRead) };
  });
  // 有的中转站会把上游的 400 改成别的错误码。只要每次都是原样能收、改了就失败，意思是一样的。
  if (checks.length > 1 && checks.every((c) => c.same.reply && c.spoilt.error)) for (const c of checks) c.kind = "genuine";
  const count = (kind) => checks.filter((c) => c.kind === kind).length;

  const every = [...seen, ...signed.flatMap(({ turn }) => turn.signatures)];
  const repeated = new Set(every.filter((text, i) => every.indexOf(text) !== i));
  const idOf = (turn) => hash(turn.signatures.join(""));
  const repeats = ({ turn }) => turn.signatures.some((text) => repeated.has(text)) || past.has(idOf(turn));
  const answered = asked.filter(({ reply }) => reply && !reply.refused);
  const silent = answered.filter(({ reply }) => !reply.signatures.length);
  const idle = silent.length > 0 && silent.every(({ reply }) => reply.usage?.thinking === 0);
  /** 各不相同、又经官方核对过的签名有几个。 */
  const verified = new Set(checks.filter((c) => c.kind === "genuine").map((c) => c.turn.signatures.join())).size;
  const enough = activeRounds > 1 ? 2 : 1;

  const say = (level, short, detail) => ({ level, short, detail });
  const never = "官方每次都会重新签，重复说明中转站在拿旧回答或假签名充数。";
  const verdict = repeated.size ? say("abnormal", "签名重复使用", `同一个签名出现了不止一次。${never}`)
    : signed.some(repeats) ? say("abnormal", "签名以前出现过", `这次拿到的签名，在以前的检测里出现过。${never}`)
    : count("unchecked") ? say("abnormal", "签名没有人核对", "签名改掉一个字符照样能用。官方一定会拒收，所以背后不是官方 Claude。")
    : count("rejected") ? say("abnormal", "签名不被承认", "中转站给的签名，原样带回去就被拒收了。签名是假的，或者在半路被改坏了。")
    : signed.length && silent.length ? say("suspicious", "有的回答没有签名", `问了 ${answered.length} 次，有 ${silent.length} 次没有签名。这道题官方每次都会思考并签名，中转站可能混用了不同的来源。`)
    : verified >= enough && !count("dropped") ? (activeRounds > 1
      ? say("ok", "签名每次都不同，也经得起核对", `同一道题问 ${activeRounds} 次${answered.length < activeRounds ? `（成功 ${answered.length} 次）` : ""}，拿到的签名都不一样。原样带回去能用，改掉一个字符就被拒收，和官方的表现一致。${verified < signed.length ? `有 ${signed.length - verified} 个因为请求出错没有核对完。` : ""}`)
      : say("ok", "签名经得起核对（快速 1 轮）", "快速模式验证了 1 个签名：原样带回去能用，改掉一个字符就被拒收。如需排查多签名轮换，建议再跑一次完整检测。"))
    : verified && count("dropped") ? say("suspicious", "只有一部分签名是官方的", `${checks.length} 个签名里只有 ${verified} 个经官方核对过，其余的改坏了也没人管。中转站可能混用了不同的来源。`)
    : count("dropped") ? say("suspicious", "签名验不了", "签名改坏了也没有报错，思考也没有用上。中转站可能把思考删掉了，也可能背后不是官方 Claude。")
    : silent.length >= enough ? (idle ? say("suspicious", "没有思考", "这道题官方每次都会思考，这里却没有。思考可能被关掉了，也就没有签名可以核对。") : say("suspicious", "回答里没有签名", "这道题官方每次都会思考并签名，这里却没有给签名。签名可能被中转站删掉了，也可能背后不是官方 Claude。"))
    : say("unknown", "签名没有验成", asked.every(({ reply }) => !reply) ? `提问没有成功：${asked[0].error.message}` : "有几次请求没有成功，不够下结论。");

  const without = (reply) => (!reply ? "没有成功" : reply.refused ? "被官方的安全机制拦下" : "没有签名");
  const missing = (reply) => (reply && !reply.refused && answered.length > 1 ? "suspicious" : "unknown");
  const taken = (read) => (read ? "收下，思考用上了" : read === false ? "收下，但思考没用上" : "收下");
  const refusedText = (error) => `拒收：${clip(error.message, 160)}`;
  const evidence = asked.map(({ reply, error }, i) => {
    const c = checks.find((check) => check.i === i);
    return {
      次数: i + 1,
      签名编号: c ? c.turn.signatures.map((text) => hash(text).slice(0, 8)).join("、") : "没有",
      思考: reply ? `${thoughtOf(reply)} token` : `出错：${error.message}`,
      原样带回: c ? (c.same.error ? refusedText(c.same.error) : taken(c.read)) : "—",
      改一个字符: c ? (c.spoilt.error ? refusedText(c.spoilt.error) : taken(c.spoiltRead)) : "—",
    };
  });
  const findings = [finding(verdict.level, "官方签名", verdict.detail, evidence)];

  asked.forEach(({ reply, error }, i) => {
    const c = checks.find((check) => check.i === i);
    if (!c) return tag(reply ?? error, missing(reply), reply ? without(reply) : error.message);
    const again = repeats(c);
    tag(reply, again ? "abnormal" : "ok", again ? "签名和别的回答重复了" : `思考 ${thoughtOf(reply)} token，签名 ${hash(reply.signatures[0]).slice(0, 8)}`);
    tag(c.same.reply ?? c.same.error, { rejected: "abnormal", unsure: "unknown", dropped: "suspicious" }[c.kind] ?? "ok", c.same.error ? refusedText(c.same.error) : taken(c.read));
    tag(c.spoilt.reply ?? c.spoilt.error, { unchecked: "abnormal", dropped: "suspicious", genuine: "ok" }[c.kind] ?? "unknown", c.spoilt.error ? (c.kind === "genuine" ? "拒收，和官方一样" : c.spoilt.error.message) : taken(c.spoiltRead));
  });
  if (got.bare) tag(got.bare.reply ?? got.bare.error, got.bare.reply ? "ok" : "unknown", got.bare.reply ? "只用来对比输入的多少" : got.bare.error.message);

  // 换个型号
  let other = null;
  if (got.other) {
    const read = got.otherBare.error ? null : wasRead(got.other, got.otherBare, first);
    const [mine, theirs] = [nice(model), nice(stranger)];
    // 自己每次都读得到，换了型号就读不到，才说明是型号的缘故，而不是号池换了账号。
    const steady = checks.length > 0 && checks.every((c) => c.read);
    other = read ? finding("abnormal", "换个型号读思考", `官方的 ${theirs} 读不了 ${mine} 写的思考，这里却读到了。这段思考不是 ${mine} 写的，或者 ${theirs} 也不是真的。`)
      : got.other.error || got.otherBare.error ? finding("unknown", "换个型号读思考", `没有测成，这个中转站可能没有 ${theirs}：${clip((got.other.error ?? got.otherBare.error).message, 160)}`)
      : read === false && steady ? finding("ok", "换个型号读思考", `${mine} 写的思考，换成 ${theirs} 就读不到了，和官方规则一致。`)
      : finding("unknown", "换个型号读思考", "思考有时用不上，可能是中转站在换账号，看不出是不是型号的缘故。");
    findings.push(other);
    for (const [result, text] of [[got.otherBare, "只用来对比输入的多少"], [got.other, read ? "读到了本不该读到的思考" : "读不到，和官方一样"]]) tag(result.reply ?? result.error, result.error ? "unknown" : read && result === got.other ? "abnormal" : "ok", result.error ? result.error.message : text);
  }

  // 官方一定会拒绝的请求。中转站自己也会报 400，所以要看说法，不能只看有没有拒绝。
  let wrong = "";
  if (got.off) {
    const { reply, error } = got.off;
    const said = error && refusalIn(error.message);
    const same = said && said === refusalOf(model);
    const rule = `在 xhigh 强度下要求关掉思考，官方的 ${nice(model)} 会拒绝`;
    if (said && !same) wrong = `要求关掉思考时，报错是 ${said.whose}说法，不是 ${nice(model)} 的，背后可能换了型号。`;
    const level = same ? "ok" : wrong || (reply && verdict.level !== "ok") ? "suspicious" : "unknown";
    findings.push(finding(level, "官方会拒绝的请求", same ? `${rule}。这里也拒绝了，报错和官方的一样。`
      : wrong || (error?.status === 400 ? `拒绝了，但报错不是官方的说法，看不出是不是同一个原因：${clip(error.message, 160)}`
      : error ? `没有测成：${clip(error.message, 160)}`
      : `${rule}，这里却照常回答。${verdict.level === "ok" ? "签名是真的，多半是中转站改写了请求。" : "背后可能不是这个型号。"}`)));
    tag(reply ?? error, level, same ? "拒绝了，报错和官方一样" : wrong ? `报错是 ${said.whose}说法` : error ? error.message : "官方会拒绝，这里却收下了");
  }

  // 签名是真的也可能换了型号：读到了不该读到的思考，或者报错是别的型号的说法。
  const doubt = other?.level === "abnormal" ? { level: "abnormal", short: `思考不是 ${nice(model)} 写的`, detail: other.detail }
    : wrong ? { level: "suspicious", short: `报错不是 ${nice(model)} 的说法`, detail: wrong } : null;
  const level = worst([verdict.level, doubt?.level]);
  return {
    level,
    short: level === verdict.level ? verdict.short : doubt.short,
    summary: doubt ? [verdict.level === "ok" ? "签名是真的，但" : verdict.detail, doubt.detail].join("") : verdict.detail,
    findings,
    /** 型号也对得上，不只是官方 Claude。 */
    exact: verdict.level === "ok" && other?.level === "ok" && !wrong,
    stats: { verified, rounds: activeRounds },
    viz: asked.map(({ reply }, i) => {
      const c = checks.find((check) => check.i === i);
      return c ? { id: idOf(c.turn), repeated: repeats(c), same: c.same.reply ? "收下" : c.kind === "rejected" ? "拒收" : "没测成", spoilt: c.spoilt.reply ? "收下" : c.kind === "genuine" ? "拒收" : "没测成", level: repeats(c) ? "abnormal" : { genuine: "ok", dropped: "suspicious", unchecked: "abnormal", rejected: "abnormal" }[c.kind] ?? "unknown" } : { id: null, note: without(reply), level: missing(reply) };
    }),
  };
}
