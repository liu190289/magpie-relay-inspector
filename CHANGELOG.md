# 更新日志

本文件记录 `magpie-relay-inspector` 的主要版本变更。

## [未发布]

### 修复与优化
- **首字和生成速度重新测准**（`lib/speed.mjs`）：首字从请求真正发出算到第一段内容，思考也算，不含 Claude Code 启动和重试等待的时间；速度只算真正在生成的那段时间。只回一两个词、攒好一次放出来、流断在半路又重来的请求量不准，不再计入平均。旧记录里的首字和速度是按旧方法量的，不要和新记录直接比。
- **官价表**（`lib/pricing.mjs`）：检测前的预估和检测后的折算共用一份按型号列出的官方价，取代原来粗略的分档价；不认识的型号只报用量，不报金额；旧记录的金额也按新表重算。
- **报错诊断更准**：
  - `404` 分清「地址不对」「模型名不对」和「看不出，两样都要核对」；同一次检测里已经有请求成功过的，不再怪地址；
  - 中转站没有渠道或账号能接这个型号时单独提示，不再说成网关不可达；余额不足的 `403` 不再说成被拒绝；
  - `HttpMessage` 这类程序名不再误判成 RPM 限流；型号名和常见分组名里的 `codex`、`claude-code` 不再误判成只允许特定客户端；
  - 只许 Claude Code 用的分组，不管中转站回的是 `403` 还是 `503`，都会提示把「调用方式」切到 Claude Code；
  - 直连 claude-relay-service 时，报错会带上真正的原因。
- **记录页**：列表上方不再露出「null」。
- **中转站用量**：只看用量的账号本来就没有模型，Magpie 不再为此弹出红字报错。

## [0.2.0] - 2026-12-27

### 新增
- **号池逐号独立展示**：公开号池可用账号 ≤ 6 个时，在 Magpie 菜单栏卡片与插件「今日用量 → 剩余额度」页逐号独立显示每个账号的 5 小时 / 7 天已用比例与重置时间；账号超过 6 个时自动折叠为号池平均值。
- **兼容 Lyn-Relay 公开号池格式（`/_quota/api`）**：支持直接填写 `https://api.lyn-relay.win/quota` 或 `/_quota/api`，自动识别 `window_5h` / `window_7d`、`used_pct` / `remaining_pct`、`reset_in_seconds` 并过滤离线/停用账号。
- **内置 Lyn-Relay 默认预设**：
  - Magpie 供应商「中转站用量」新增「Lyn-Relay（默认中转，填密钥即用）」一键接入方式；
  - 自动关联公开号池页 `https://api.lyn-relay.win/quota` 与人民币（`¥`）计费显示，低余额时提供一键跳转 `/purchase` 充值提示；
  - 临时检测与添加号池页默认预填 `https://api.lyn-relay.win` / `https://api.lyn-relay.win/quota`（测其他中转站时可直接覆盖）。
- **人民币 / 美元币种支持**：自动识别 Sub2API `/v1/usage` 中的 `CNY` / `USD` 单位，并在「今日用量」表格支持一键切换单个中转站的显示币种（`自动` / `¥` / `$`），同步生效于菜单栏卡片。
- **快速体检档位 + 费用预估 + 实际消耗汇总**：
  - 检测页右上角新增「快速体检 / 完整四项」切换（快速档跳过高消耗智商题，签名缩减为 1 轮、缓存缩减为 2 次重复）；
  - 开始检测前动态估算请求数、输出 token 与大致官价范围；检测完成后在页面与导出的 Markdown 报告汇总实际消耗 token 与估算费用。
- **TTFT（首字延迟）与 TPS（生成速度）**：流式直连与 Claude Code agent 模式均实时采集每条请求的首字延迟和输出速度（`tok/s`），展示于竖线悬停提示、报告标题栏、历史记录及导出的 Markdown 报告。
- **双站横向对比（PK 模式）**：在「记录」页支持勾选任意两条已完成记录并排对比四项结论、TTFT/TPS 与消耗，并支持一键导出 Markdown 对比表格（`POST /api/compare`）。
- **中文人话报错翻译官（`lib/diagnose.mjs`）**：自动识别 `401`、`403`（含仅限官方 Claude Code）、`429`（余额/并发预扣 vs 并发限流）、`529`（上游过载）、`530`/`502`/`524`（隧道或网关失联）、`404`、超时与连接失败等英文报错，在详情页、竖线提示与导出报告中给出中文人话原因与排查建议。
- **Token 过期自动无感重载**：插件更新或本地后台重启导致旧标签页收到 `401` 时，自动刷新页面获取新 Token 与最新界面（内置 8 秒防死循环保护），不再停留在「页面已过期，请重新打开」报错画面。

### 修复与优化
- **Windows 全面兼容**：
  - `findClaude()` 支持识别 Windows 下 npm 全局安装的 `claude.cmd` 及 `%APPDATA%\npm` 等路径；
  - `agentCommand()` 在 Windows 上将 `USERPROFILE` / `APPDATA` / `LOCALAPPDATA` / `TEMP` / `TMP` 隔离至沙箱临时目录，透传必需系统环境变量，并启用 `windowsHide: true` 防止弹黑框；
  - 对 `.cmd`/`.bat` 改用 `cmd.exe /d /s /c` 启动，消除 Node 24 `DEP0190` 警告；
  - 修复新版 `claude.exe` 仅在 `assistant` 事件保留 `thinking_tokens` 导致思考量读取缺失的问题；
  - `magpieDir()` 支持 Windows `%APPDATA%\magpie` 配置目录回退；
  - 测试套件全面适配 Windows（NTFS 权限断言、跨平台假 `claude` 脚本、兼容新版 Claude Code `<system-reminder>` 与动态 `x-anthropic-billing-header`，并在 `mock-relay` 中自动避开 WHATWG Fetch 禁用的 `6665–6669` 等端口），Windows 下 78/78 全部通过。

## [0.1.0] - 2026-12-27

### 初始发布
- 四项中转站深度检测：提示词注入、模型真伪（官方思考签名三轮核对 + 篡改拒收 + 跨型号读思考 + xhigh 报错比对 + Dubias 数字样本指纹）、模型智商（7 题官方思考量基准）、缓存读取。
- 支持通过隔离环境下的官方 Claude Code（`--bare` 无工具单轮）或直连 Anthropic / OpenAI Chat / Responses 接口检测。
- 今日真实用量与扣费统计（支持 `new-api`、`sub2api`、`claude-relay-service` 及通用 OpenAI 余额接口）与公开号池状态读取。
- Magpie 官方菜单栏用量卡片集成与直接填写中转站地址/密钥即用模型。
