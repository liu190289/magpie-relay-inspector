import { createBilling } from "./lib/billing.mjs";
import { resolveOptions } from "./lib/config.mjs";
import { startManaged } from "./lib/managed.mjs";
import { menuBarHooks } from "./lib/menubar.mjs";
import { createStore } from "./lib/store.mjs";

let running;

// magpie 的插件入口：启动检测页面的本地服务，并提供菜单栏用的用量卡片。
export default {
  id: "magpie-relay-inspector",
  server: async ({ client } = {}, input = {}) => {
    const options = resolveOptions(input);
    const store = createStore(options.dataDir);
    const billing = createBilling(options);
    // 端口被占用时只影响检测页面，菜单栏照常工作。
    running ??= startManaged(input, { deps: { client, billing } }).catch((error) => {
      running = undefined;
      console.error(error.message);
    });
    await running;
    return menuBarHooks({ options, settings: store.settings, billing });
  },
};
