import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const KEEP = 200;
const ID = /^[0-9a-z-]{10,60}$/;

export function createStore(dataDir) {
  const reports = join(dataDir, "reports");
  mkdirSync(reports, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dataDir, 0o700);

  const read = (file, fallback) => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return fallback;
    }
  };
  // 先写临时文件再改名，中途退出也不会留下半个文件。
  const write = (file, value) => {
    writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 1), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };
  const ids = () => readdirSync(reports).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort().reverse();

  return {
    settings: () => read(join(dataDir, "settings.json"), {}),
    saveSettings: (value) => write(join(dataDir, "settings.json"), value),
    baselines: () => read(join(dataDir, "baselines.json"), {}),
    saveBaselines: (value) => write(join(dataDir, "baselines.json"), value),
    saveReport(job) {
      write(join(reports, `${job.id}.json`), job);
      for (const id of ids().slice(KEEP)) rmSync(join(reports, `${id}.json`), { force: true });
    },
    report: (id) => (ID.test(id) ? read(join(reports, `${id}.json`), null) : null),
    deleteReport: (id) => ID.test(id) && rmSync(join(reports, `${id}.json`), { force: true }),
    reports: () => ids().map((id) => read(join(reports, `${id}.json`), null)).filter(Boolean),
  };
}
