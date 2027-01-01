# Hespera v3.5 本机交付报告

本轮以 `main @ aef07b083631b7cb31bba4be1abe35d6a9dd5811` 为基线，直接在主工作区集成。交付形式为未暂存的源码、双语截图、日志摘要和二进制补丁。未提交、推送或连接线上主机。以下结论限于 Windows 本机、回环服务与合成数据。Track B 和 Tauri 原生端保留独立验收。

## 交付范围

[七阶段台账和十四条契约](PHASE35-LEDGER.md) 列出各阶段模块及验收入口。[迁移矩阵](MIGRATION-MATRIX.md) 记录主库 v30 → v34 的 18 张增量表、恢复冻结和回退方法。[机器可读结果](PHASE35-EVIDENCE.json) 保存门禁退出状态、日志摘要、测试计数、浏览器交互和截图摘要。

1. 共享契约新增泳道图、执行快照、权限修订、设备能力和四版增量。原有 v27–v30 表定义、退役渠道工具清洗和 Debian 演练脚本保留。
2. 标准宿主新增声明式插件页面和受限调用、节点运维与传输、目标、反思、晨报、自动化决策、统计、离线评估和号池工具消费。
3. 控制台统一三段导航与顶栏，增加权限浮层、草稿入口、泳道和运行视图，保留三期保存版本的读取与转换。
4. 运行时按不可变版本实例化。总控派单校验租约、允许目标、并发、轮次和预算，支持提问升级、局部结果保留和受控合并。
5. 项目登记、授权扫描、本地克隆复用、独立分支、工作区上下文、知识提议、干净槽位复用及清理留档已接入。
6. 桌面端增加悬浮形态、皮肤、快捷指挥栏、拖放和框选。设备通道由共享协议生成，桌宠控制需要逐设备授权。
7. 本机门禁运行器与证据校验器收集原始输出，校验构建与源码一致性、回放记录和图片。复核补丁按同一基线累计。

## 本机实测

测试有交叉覆盖，不合计为独立用例总数。命令均以 `npm run` 执行。每项日志在 `reports/phase35-<命令名>.log`，文件名中的冒号换成短横线。配套 `.log.json` 保存退出状态与 SHA-256。

| 命令 | 实测结果 |
| --- | --- |
| `backend:typecheck`、`backend:build` | 后端与测试类型检查通过。TypeScript 5.9.3 构建 3,681 个文件 |
| `test:boundaries`、`protocol:check` | 9/9，设备协议 TS 和 Rust 生成物一致 |
| `standard-runtime-dependency-check` | 104 个模块，79 个操作，`channelQq = 0`。隔离测试 22 个文件、85 项通过 |
| `i18n:check`、`jargon:check` | 12 份词典、547 个双语键，公开文案扫描通过 |
| `console:check`、`console:test`、`console:build` | 类型检查与生产构建通过，52 个文件、573/573 |
| `test:phase3` | 23 个文件、86/86。附带隔离运行 85 项、SQLite 服务契约 8 项、离线 RESP 测试 8/8 |
| `test:phase3-browser`、`phase3:evidence` | 真实 Chrome，4 张三期截图，32 条历史契约与 13 个演练入口检查，错误列表为空。新回放隔离在 `reports/phase35-phase3-browser/` |
| `test:platform-security` | 242 项，239 通过、0 失败、3 项按环境跳过，详见下文 |
| `eval:v2` | 离线夹具 8/8，另 7 个强制检查通过。pass@3 和 pass^3 均为 1，无否决 |
| `test:phase35`、`phase35:workspace` | 新增 8 个文件、31/31。单独重跑工作空间 10/10，含 Windows 占用、双仓、合并、重叠复用、缓存边界和脏清理 |
| `test:phase35-browser` | 回环 `openStandardHost` 和真实 Chrome，6 张截图。三档权限、两种草稿入口、跨列拖动、换头、折返、按次重绑、子任务树、双仓和唯一插件钉选均有断言 |
| `phase35:migration-replay` | SQLite v30–v34 逐版升级，冻结摘要 4 个，离线档恢复 2 次，最终 65 张业务表。PostgreSQL 与 MySQL 只做离线计划校验 |
| `phase35:desktop` | 前端类型、6 个文件 34/34、生产包与单 Vue 运行时验证通过。Rust 未编译 |
| `phase35:evidence` | 核对上述 20 个子命令的状态与日志、构建清单、台账、回放和图片。输出 `reports/phase35-evidence.json` |

额外执行 `node scripts/phase3-migration-replay.mjs`。合成旧库走重新封装和保留密钥两条路径，共 6 次预演、迁移和校验操作，恢复 2 份 SQLite 档。每份 58,158 行，含消息 23,504 条、会话 28 个、记忆 2,648 条、倒排记录 31,758 条、承诺 28 条。原始输出在 `reports/phase35-legacy-replay.log`。这些数字只属于本轮合成样本。

## 浏览器证据

视口 1440 × 1000。截图保存整页，允许纵向滚动。页面横向溢出、顶栏右界、可见内部术语及英文工作区中文泄漏均有断言。两个浏览器页面并发审批返回 200 与 409。另有设备 WebSocket 测试验证设备授权、当前挑战、撤权和过期，未使用已打包的原生桌宠参与浏览器回放。

| 中文浅色 | 英文深色 |
| --- | --- |
| [执行权限](screenshots/phase35/permission-light.zh-CN.png) | [运行和两项子任务](screenshots/phase35/run-tree-dark.en-US.png) |
| [工作流草稿](screenshots/phase35/draft-light.zh-CN.png) | [项目及两仓绑定](screenshots/phase35/projects-dark.en-US.png) |
| [泳道编排](screenshots/phase35/swimlanes-light.zh-CN.png) | [泳道编排](screenshots/phase35/swimlanes-dark.en-US.png) |

[浏览器断言记录](screenshots/phase35/workflow-interactions.json) 对应本轮截图。测试仓、设备和模型都是测试身份，回放拦截非本机页面请求。

## 运行边界与复验

- 工作流模型返回受限步骤，宿主装配包含检查和折返的泳道图。缺少已配置模型时使用可编辑模板。只有主人控制台显式启用极速后才自动保存并触发。外部渠道的 `/draft` 提供编辑入口。总控使用进程内 MCP 工具调用，系统泳道按目标换行拆分。受控 CLI 写入和子任务合并限定在本机托管工作树，远端子任务限只读。
- 目标、反思和晨报支持主动触发。自动化决策作用于已有流程。插件只接纳许可的声明式能力。SSH 凭据需要受保护的主密钥和支持私有内存文件系统的宿主，升级依赖签名工件。本轮运维、供应商调用和传输使用合成或回环端点，未向真实节点或供应商发出请求。
- 配置 `SHILOH_WORKSPACE_SCAN_ROOTS`、`SHILOH_WORKSPACE_MANAGED_ROOT` 和 `SHILOH_HOST_CLI_CONFIG` 划定扫描、任务与工具准入范围。登记优先绑定已有克隆，可固定提交或在派生时解析基线分支。无匹配时须另启 `SHILOH_WORKSPACE_ALLOW_CLONE=1` 并确认 HTTPS 裸仓克隆。本轮未联网克隆。共享 Git 元数据会追加 `.shiloh-workspace` 排除项。个人经验按项目与本机环境装配，冷归档不自动注入。
- 按需用 `SHILOH_WORKSPACE_CACHE_DIRS` 指定逗号分隔的仓根目录名，允许 `.cache`、`.gradle`、`node_modules`、`target`。仅保留同项目、同仓同基线、完全被 Git 忽略且满足文件安全检查的目录。带缓存的槽位不自动删除。其余干净槽位按 `SHILOH_WORKSPACE_IDLE_TTL_MS` 由旧到新回收。大目录、链接或 Windows 占用可能导致保守拒绝，未承诺固定复用时延。
- 皮肤按状态导入 PNG、GIF 或 PNG 序列，作用于本次桌面会话。贴边由本机菜单控制。网页提供设备授权入口，形态、皮肤、快捷键和截屏由本机桌面端操作。框选限制在单屏，发送前再确认。Windows 角落穿透使用原生窗口区域，其他系统仅提供小型透明窗口，Wayland 的定位和捕获受合成器限制。详见 [桌面说明](../../clients/desktop-tauri/README.md)。
- 平台安全套件的跳过项为真实 Redis RDB 校验、POSIX 发布路径符号链接及 Linux 独立守护进程配对重连。需在有对应工具和样本的环境复验。当前机器未提供 PostgreSQL、MySQL、Redis 服务端、Docker 或 Cargo / Rust 工具链。原生 CI 需执行 Rust 测试、桌面构建及打包，在实机见证热键冲突、失焦取消、混合 DPI、透明穿透、托盘、拖放、审批和截屏授权。
- Track B 由独立复核人按 [迁移矩阵](MIGRATION-MATRIX.md) 在隔离真库副本验证。先保全 v30 备份和可恢复性，复核 PostgreSQL 16、MySQL 8.4 和 Redis 7 服务契约以及真实数据、索引与冻结项。宿主机原子提交及发布另行执行。

## 本机重放

使用已安装的依赖与本地 Chrome，在仓库根目录执行下列 PowerShell 命令。脚本串行运行以保护构建清单。此 Windows 隔离沙箱的普通浏览器启动超时，本次使用仓库隔离测试开关。该开关仅用于无外部页面的受控测试环境，常规机器应保留 Chrome 默认沙箱。

```powershell
$env:PUPPETEER_EXECUTABLE_PATH = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$env:SHILOH_TEST_ISOLATED_WINDOWS = '1'
node scripts/phase35-gates.mjs
node scripts/phase3-migration-replay.mjs | Set-Content -Encoding utf8 reports/phase35-legacy-replay.log
npm run phase35:evidence -- --legacy-replay --archive
```

单独执行 `npm run phase35:evidence` 只读取已有门禁结果并生成本地摘要。归档参数另写入交付目录。补丁位于 `reports/phase35-review-1.patch` 至 `reports/phase35-review-7.patch` 和 `reports/phase35-workspace.patch`。在干净的相同基线上只需使用全量补丁一次。
