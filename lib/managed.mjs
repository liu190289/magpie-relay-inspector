import { resolveOptions } from "./config.mjs";
import { APP, startService } from "./server.mjs";

async function isOurs(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000), redirect: "error" });
    return (await response.json()).app === APP;
  } catch {
    return false;
  }
}

/**
 * magpie 的每条终端命令都会另起一个插件进程，和应用里的那个抢端口。
 * 端口已经被本插件占用时共用它，等对方退出后再接管。
 */
export async function startManaged(options = {}, { pollMs = 2000, deps } = {}) {
  const { port } = resolveOptions(options);
  let service;
  let closed = false;
  const acquire = async () => {
    try {
      service = await startService(options, deps);
      if (closed) await service.close();
    } catch (error) {
      if (error.code !== "EADDRINUSE" || !(await isOurs(port))) throw error;
    }
  };
  await acquire();
  const timer = setInterval(() => {
    if (!service && !closed) acquire().catch((error) => console.error(error.message));
  }, pollMs);
  timer.unref();
  return {
    get owner() { return Boolean(service); },
    close: async () => {
      closed = true;
      clearInterval(timer);
      await service?.close();
    },
  };
}
