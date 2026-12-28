import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

/** 页面脚本不是模块，放进一个只有空壳的环境里取出要测的函数。 */
const pick = (name) => runInNewContext(`${readFileSync(new URL("../ui/parts.js", import.meta.url), "utf8")}\n;${name}`, {
  matchMedia: () => ({ matches: true }),
  document: { querySelector: () => ({ content: "" }) },
});

test("页面：没有内容的位置什么都不画，不会露出“null”；内容没变就不重画", () => {
  const quietly = pick("quietly");
  const shown = [];
  const node = { dataset: {}, replaceChildren: (...children) => shown.push(children) };
  quietly(node, "一", () => [null, "记录", [undefined, ["基准", false]]]);
  quietly(node, "一", () => ["不该重画"]);
  quietly(node, "二", () => [null]);
  assert.deepEqual(shown, [["记录", "基准"], []]);
});
