// Magpie 的页面框架不能直接联网，这里只负责跳到插件的本地服务。
(async () => {
  const status = document.getElementById("status");
  try {
    const theme = await magpie.ready;
    const options = (await magpie.options.get()) || {};
    // 桌面窗口直连本机端口；magpie web 会给一个代理地址。
    const service = magpie.service || `http://127.0.0.1:${Number(options.port) || 3519}/`;
    const url = new URL(service, location.href);
    url.searchParams.set("uiOrigin", url.origin);
    if (theme) url.searchParams.set("theme", theme.dark ? "dark" : "light");
    // 从供应商菜单打开时，把选中的供应商带过去。
    magpie.onAction?.((action) => {
      if (action?.provider?.id) url.searchParams.set("provider", action.provider.id);
    });
    // 插件刚启用时服务可能还没起来，多试几次。第一次稍等一下，让菜单动作先到。
    for (const wait of [150, 1000, 2000, 4000]) setTimeout(() => location.replace(url.href), wait);
    setTimeout(() => {
      status.textContent = `没有连上本地服务。请在插件页把“中转站检测”关掉再打开；如果端口 ${url.port} 被占用，请在插件选项里修改 port。`;
    }, 9000);
  } catch (error) {
    status.textContent = `打开失败：${error.message}`;
  }
})();
