# v2.4 独立验收索引

基准为 `main` 的 `d2227a53`，按 [交付账本](R0-R9-LEDGER.md) 中的提交依次验收。对照表列出实现位置、验证入口与适用边界。测试名省略目录与扩展名，JS 位于 `tests`，TS 位于 `tests/typescript`，桌面 UI 位于 `clients/desktop-tauri/ui`。涉及第三方账号、原生操作系统、真实签名和外部服务的项目保持待实测状态。

## 产品决策

| 决策 | 阶段 | 核验内容与入口 |
| --- | --- | --- |
| D1 | R2–4 | TypeScript 内核、SDK、MCP 端口。重服务为可选外部边界，未引入其他常驻运行时。见 [分层](WORKSPACES.md) |
| D2 | R2–4 | 四个工程单元、插件与客户端，反向依赖和构建映射检查。见 `r2Boundaries`、`r4Layout` |
| D3 | R1、R3–4 | 管家独立运行，拟人、垂直工具与渠道经插件启停。见 `r1StandardHost`、`r3Runtime` |
| D4 | R1、R6、R9 | 独立身份和驻场 Agent，按本机登记选择设备、工作区和档案。见 `platformIdentity`、`r9Scheduling` |
| D5 | R6–7a | API 池与订阅作业分开，订阅失败不转付费模型。见 `r6Dispatcher`、`r7aRouting` |
| D6 | R7a | 共享主体按窗口预留并择优。切换主体需新审批，本机 Codex 仅一个原生登录档案。见 [配额](QUOTAS.md)、`r7aQuota` |
| D7 | R2、R6、R8 | 独立投影、稳定游标、外部会话与工作树。IDE 仅处理获准导出。见 `r6Discovery`、`r6Sessions`、`r8Git` |
| D8 | R5–7a | Hub 模型密钥、节点官方登录、设备凭据和 CI 签名分属各自环境。见 [设备](DESKTOP.md)、[档案](DEVICE-PROFILES.md) |
| D9 | R5 | Tauri 2 与 Vue 3、Hub 解析器、旧端兼容。见 `r5Desktop` 和桌面 UI 测试。Rust 等待三端执行 |
| D10 | R5 | 自节点、HostAgent、不可变制品与三种短效邀请入口。见 `r5Enrollment`、`r5Headless` |
| D11 | R5、R7b | 双皮肤、离线工具、剪贴板和同步策略。见 [剪贴板](CLIPBOARD.md)、`r7bDesktop` |
| D12 | R1–4、R6 | 单主人私有化、租户与主人复合范围、轻量控制台。见 [启动说明](STANDARD.md)、`r2Execution` |
| D13 | R5 | Windows 稳定渠道与 macOS、Linux 预览矩阵。见 [发行检查](DESKTOP-RELEASE.md)、`r5Signing`。未生成正式签名安装包 |
| D14 | R5 | 邀请登记后由主人核对确认，受限无头预授权单列。见 `r5Enrollment`、`hubConsoleSmoke` |
| D15 | R6 | Codex 版本与帮助实测，合成进程跑通发现、续聊、取消、恢复、只读对账。见 `r6Cli`、`r6Hub`。真实账号闭环待验 |
| D16 | R6 | 默认最小统计、授权正文与独立模型外发。见 [会话中心](SESSION-HUB.md)、`r6Sessions` |
| D17 | R1、R3、R6、R8–9 | 任务中心显示父子任务、执行号、尝试与证据。场景包并行、单支重试与晨报。见 `r8Dag`、`r6Dispatcher` |
| D18 | R4、R9 | 版本绑定离线报告、独立验收和受限修复。见 [自动化](AUTOMATION.md)、`r4Evaluation`、`r9Gate`、`r9Repair` |
| D19 | R8 | 不可变行锚、评论批次和主人阻断、授权 Git。限当前 Hub 设备预先登记的仓库。见 [评审](DEVELOPMENT.md)、`r8Review` |
| D20 | R7b–9 | 目录只读浏览、HTTP 互传、事件规则和配置版本诊断。见 `r7bTransfers`、`r8Hub`、`r9AutomationHub`、`r9CliConfigHub` |
| D21 | R5-ext | 三类设备、带外确认、L2、签名升级、v2 上线、删钥。见 [接入手册](DEVICE-NODES.md)、`r5ExtNodes`、`deviceNodes` |
| D22 | R7b-ext | 设备页登记与文件直连、256 KiB 广播、路由探活及中转。见 [互传](TRANSFERS.md)、`r7bExtDirect`、`DeviceTransfer.vue` |

## 冻结工程约束

| 约束 | 核验对象 | 主要证据 |
| --- | --- | --- |
| R0 | 分开领取、保护执行事实、拒绝异常 SSE、隔离租约、恢复冻结 | `r0CommitmentSafety`、`r0Streaming`、`r0DeviceLease`、`r0Recovery` |
| E1 | 工作区与包内依赖图、别名和动态依赖 | `scripts/check-boundaries.mjs`、`r2Boundaries` |
| E2 | 身份与六方授权交集、父预算和取消信号 | `platformIdentity`、`r9Scheduling` |
| E3 | 承诺、审批、任务、执行、租约、回执各自持久化与幂等对账 | `r2Execution`、`r2DeviceAuthority` |
| E4 | 签名清单与短期邀请分离 | `r5Signing`、`r5Enrollment` |
| E5 | 逻辑自节点与物理节点隔离、地址选择、非回环 TLS | `deviceEnrollment.ts`、`r5Headless` |
| E6 | 委派工具、异步调度、单笔作业授权与取消 | `standaloneWorkDispatcher.ts`、`r6Dispatcher` |
| E7 | v1 保留，v2 协商、队列、回执、生成类型与共享样本 | [协议说明](DEVICE-V2.md)、`npm run protocol:check` |
| E8 | 原生系统集成、受限采集、稳定记录边界、背压和确认 | `r5Window`、`r5Desktop`、Rust 单测待运行 |
| E9 | 外部投影与会话、工作树、引用三种写锁 | `sqliteExternalSessions.ts`、`sqliteWriterLocks.ts`、`r8Git` |
| E10 | 同仓插件、受信 MCP 与静态皮肤边界，八态生命周期与出站检查 | [插件说明](PLUGINS.md)、`r3PluginHost` |
| E11 | SQLite WAL、逻辑命名空间、无强制 Redis 和渠道、Node 22.15 起 | `r1StandardHost`、`r2PluginStorage` |
| E12 | 风险与数据权限分开，正文、外发、模型、记忆和插件分别判断 | `platformIdentity`、`r6Sessions`、`r7bClips` |
| E13 | 五级并发队列、受限审计、发布回滚和干净恢复 | `r9Scheduling`、`r4Release`、[恢复说明](RECOVERY.md) |
| E14 | 基线后按阶段迁移和回归 | [逐阶段命令与提交](R0-R9-LEDGER.md) |
| E15 | 允许能力和额度未知，不擅自推定支持或额度 | `r7aHub`、`r7aQuota` |
| E16 | 插件停用后仍由宿主执行删除、撤权、核实和恢复 | `r3Runtime`、`r9ExecutionErasure` |
| E17 | 新装 standard 与存量 legacy-compatible | `r1StandardHost`、`phase3RuntimeWiring` |
| E18 | 领取者与处理器、非正文审计、普通结算与对账、独立租约代次 | `r0CommitmentSafety`、`r0DeviceLease`、`r9ExecutionErasure` |
| E19 | 同一宿主与派发器，漂移拒绝、无脚本和白名单组件 | `r3Pack`、`plugins/batch-inspection` |
| E20 | 父子任务唯一事实源、独立 attempt、证据冲突挂起 | `r8Dag`、`r6Dispatcher` |
| E21 | 目标版本、受信工作流和必需检查，分段证据与权限时效 | `r9Checks`、`r9Gate`、`r2Artifact` |
| E22 | 单文件 L2，三次上限、同指纹熔断、未知冻结、受控发布 | `r9RepairPolicy`、`r9Repair`。只支持指定 TS 或 JS 格式修复 |
| E23 | 不可变行评论、三域单写、工作区冲突与安全回收 | `r8Review`、`r8Git`、`r8Hub` |
| E24 | 登录仅属官方客户端，版本准入、占用与非秘密配置 | `r7aProfile`、`profile.rs`。Windows 侧车待原生验证 |
| E25 | 首请求输出保护、兼容重试和路由共享预算 | `r0Streaming`、`r7aRouting`、`r7aEnvironment` |
| E26 | 多窗口配额、按执行去重、独立设计与五项许可核对 | `r7aQuota`、[上游台账](UPSTREAM-LICENSES.md) |
| E27 | 临时文件独立目录、空间预留、限权下载、到期清理、排除备份 | [互传说明](TRANSFERS.md)、`r7bObjects`、`r7bTransfers` |
| E28 | 定时任务与原文验签、限流、去重、受限申请与事件归并 | `r9Cron`、`r9Webhook`、`r9Dispatcher`、`r9AutomationHub` |
| E29 | 纯文本、无脚本 Skill、获准引用、本地核准与版本诊断 | `r9ConfigSync`、`r9CliConfigHub`、`r9Desktop`。Windows 本地写入待验证 |
| E30 | 删除代次、三态简报、同步最小化、工作树回收、切号准入、剪贴板墓碑 | `sqliteMemoryBoundary`、`r6Sessions`、`r8Git`、`r7aProfile`、`r7bClips` |
| E31 | 双端固定、独立密文、断线冻结、最小能力上线换绑与紧急撤权 | `r5ExtSsh`、`r5ExtHeadless`、`r5ExtNodes`、`r0Recovery`。OpenSSH 实机与用户级 systemd 待 Linux 验证 |
| E32 | 双端证书固定、一次票据、预认证限流、分块与整件摘要、发布互斥、回执和上限 | `directSignals.ts`、`directTls.ts`、`directTransferEngine.ts`、`r7bExtTls`、`r7bExtDirect`、原生 `direct*.rs`。回环 TLS 实测，跨公网及 Rust 待复验 |

## 复验步骤与证据判定

使用项目声明的依赖与工具链，在干净检出上执行以下命令。根工作区、控制台及桌面 UI 的安装环境应分别核对。构建和测试会共用输出目录，按行依次执行。对比评测文件的提交号与 `git rev-parse HEAD`，同时检查源码、模型、Prompt、规则、Pack 和工具版本。可在完整工具链中使用保留原始清单的 `npm test` 和 CI 复验。

```powershell
git status --short --branch
git log --oneline --reverse d2227a53..HEAD
$env:BACKEND_TEST_TIMEOUT_MS = '150000'
npm.cmd run verify:phase
npm.cmd run test:boundaries
npm.cmd run test:r5-ext
npm.cmd run test:r7b-ext
$env:BACKEND_TEST_CONCURRENCY = '8'
npm.cmd run test:platform-security
$env:BACKEND_TEST_CONCURRENCY = '6'
npm.cmd run protocol:check
node tests/hubConsoleSmoke.mjs
$env:CHROME_PATH = $env:PUPPETEER_EXECUTABLE_PATH
node tests/consoleFrontendSmoke.mjs
npm.cmd --prefix clients/desktop-tauri/ui run typecheck
npm.cmd --prefix clients/desktop-tauri/ui test
npm.cmd --prefix clients/desktop-tauri/ui run build
node clients/desktop-tauri/smoke.mjs
npm.cmd run eval:v2 -- --k 3 --output ../shiloh-r0-r9-evaluation.json
npm.cmd run release:verify
```

- `verify:phase` 包括两项后端类型检查、依赖图和协议生成一致性、控制台构建、后端测试、控制台类型检查和单测、迁移报告及离线评测。最后复核安全项是否每次都通过，单项失败应否决。合并专项和阶段专项有重叠，不能相加作为独立覆盖量。
- Windows 本地阶段命令执行 portable 全集和当前可用的环境套件，明确列出不可运行的文件数。环境登记见 `tests/suites/environment.json`。本机缺 Redis 及 RDB 校验器、文件符号链接权限、原生 POSIX、其他操作系统、Info-ZIP 和已安装发行版等条件。JS 公式用例另需可验证的进程总内存隔离。CI 仍保留全清单。
- 本机使用 Node 24.14.0、npm 11.9.0、TypeScript 5.9.3，`BACKEND_TEST_CONCURRENCY=6`。Windows 需将 `SHILOH_TEST_PRIVATE_ROOT` 指向存在的本机私有临时目录，将 `PUPPETEER_EXECUTABLE_PATH` 和 `SHILOH_AGENT_TEST_CHROMIUM` 指向本机 Chrome。本次受限身份只在合成页面和回环测试使用 `SHILOH_TEST_ISOLATED_WINDOWS=1`，浏览器内层沙箱关闭。正常环境及 CI 请保留浏览器沙箱。
- R5-ext 使用合成凭据、模拟 SSH 与回环 WebSocket 对照 [三种设备接入与换绑](DEVICE-NODES.md)。另在隔离 Linux 测试机验证 OpenSSH、用户服务、密钥隔离和真实来源制品。R7b-ext 在回环上跑真实 Hub 与双向 TLS，桌面界面 smoke 使用受控原生桥。另按 [互传](TRANSFERS.md) 在两台测试设备上核对 LAN、虚拟组网、IPv6、IPv4、DDNS、网卡切换、证书固定、断线与离线中转。
- 原生桌面需在 Windows、macOS 与 Linux 各自执行 `cargo test --manifest-path clients/desktop-tauri/src-tauri/Cargo.toml` 及同路径 `cargo build --release`，核对首次依赖锁和三端制品。还须验证安装、更新、来源签名、系统授权、TLS、离线重连、采集与停止、Windows 本机配置同步。旧伴侣和旧节点保留。
- 业务复验需要另行准备获准测试身份与设备，核对官方 CLI 订阅、提供方限额和真实工作流检查。此次无真实账号、远端推送或生产访问。Git 使用隔离的本机临时仓库和模拟推送。没有可靠进程表时工作树回收应被拒绝。修复仅覆盖已声明的格式工具与目标路径，外部事件只申请元数据核对。
- 提交前的发布校验验证临时工作树副本。干净提交的发布校验使用 `.release/<完整提交号>`。恢复验证要求独立目录，旧租约与授权失效，执行事实不得被清空或重放。线上切换前应另行复核 [安全基线](../SECURITY_BASELINE.md)、[许可](UPSTREAM-LICENSES.md) 与 [恢复](RECOVERY.md)。

## 完整 Git Bundle 与本机证据

交付目录包含 `shiloh-r0-r9.bundle`、`shiloh-r0-r9-verification.json`、`shiloh-r0-r9-evaluation.json`、`SHILOH-ACCEPTANCE.md` 和实跑日志。Bundle 包含 `main` 与 `feat/shiloh-platform-r0-r9` 的全部可达历史。构建输出、依赖缓存、测试数据、运行凭据与本机证据均不随源码检出。

在受信任的本地仓库根目录运行下列命令，第二个参数为存有四件交付物和日志的目录。若仅携带四件交付物，可省略 `--logs`。核对外部提供的 Bundle SHA-256 和最终提交号后再使用。哈希用于发现内容不一致，来源身份仍需独立确认。

```powershell
node docs/delivery/verify-evidence.mjs .. --logs
```

脚本仅使用 Node 内置模块与本机 Git，检查交付摘要、可选日志摘要、评测轮次与必过项、阶段提交、两分支历史和验收索引。它在交付目录新建空白裸仓，执行 `git bundle verify`、解包并建立两个本地引用、`git fsck --full --strict` 和 `git diff --check`，保留恢复目录并输出路径。没有配置远端，也不检出或执行恢复仓内的代码。此步骤只检查交付材料，一次独立功能验收仍需运行前述门禁并完成实机测试。
