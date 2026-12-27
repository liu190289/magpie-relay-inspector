import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startManaged } from "../lib/managed.mjs";

const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
const options = async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-managed-"));
  return { port: await freePort(), dataDir: join(dir, "data"), configDir: dir, gateway: "http://127.0.0.1:9" };
};

test("第二个进程共用服务，第一个退出后接管", async () => {
  const opts = await options();
  const first = await startManaged(opts, { pollMs: 30 });
  const second = await startManaged(opts, { pollMs: 30 });
  assert.deepEqual([first.owner, second.owner], [true, false]);
  await first.close();
  for (let i = 0; i < 100 && !second.owner; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(second.owner, true);
  await second.close();
});

test("端口被别的程序占用时说清楚", async () => {
  const opts = await options();
  const other = createServer((_, res) => res.end("{}"));
  await new Promise((r) => other.listen(opts.port, "127.0.0.1", r));
  await assert.rejects(startManaged(opts), /已被占用/);
  other.close();
});
