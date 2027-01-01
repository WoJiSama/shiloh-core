# Hespera 二期交付证据索引

基线为 v2.1，起点为 `feat/shiloh-platform-r0-r9` 的 `f705431c7f91bf9b0a68c2b66f4e3ba3abf545d0`。本表列出每项要求的实现入口、证据和适用范围。通过数、跳过数、实际提交与摘要由核验程序从本次产物读取。覆盖编号表示能定位证据，原生打包、真机和联网结果单独记录。

- [迁移矩阵](MIGRATION-MATRIX.md) 记录 146 个原操作、11 个新增操作及 537 条基准用例。
- [安全基线](../SECURITY_BASELINE.md) 记录授权、外发、主机和安装边界。[一期验收](ACCEPTANCE.md) 保留 55 项原要求。
- [命令清单](phase2-gates.json) 定义 21 道 Windows 离线门禁。表中末列使用清单里的名称。
- [外部环境验收](PHASE2-EXTERNAL.md) 记录 Docker、三端桌面、官方订阅账号验证方法。三组均为 `PENDING_EXTERNAL_ENV`。

## 产品需求

| 编号 | 已实现范围及限制 | 核心文件 | 离线门禁 |
| --- | --- | --- | --- |
| P2-D1 | 八域重构、浅深主题、双语词库、快捷跳转及移动布局。原操作保留授权入口 | `packages/console/src/router.ts`、`packages/console/src/domains/domainViews.test.ts`、`tests/phase2Browser.mjs` | phase, i18n, jargon, domfinal, smoke |
| P2-D2 | 首页四个额度环、角色会话、任务抽屉与审批页、设备和模型管理、按启用状态显示插件、系统评测 | `packages/console/src/domains/overview/index.vue`、`packages/console/src/domains/tasks/index.vue`、`packages/console/src/domains/plugins/index.vue`、`tests/hubConsoleSmoke.mjs` | hub, domfinal, phase |
| P2-D3 | 实时观看、带游标续看、缺口、追问、撤权与中断。受设备能力约束 | `apps/server/bootstrap/liveSessionBroker.ts`、`apps/server/bootstrap/standaloneDeviceV2.ts`、`packages/console/src/domains/sessions/index.vue`、`tests/typescript/p2LiveCli.test.ts` | phase2, domfinal, protocol |
| P2-D4 | 自动化规则复用订阅额度账本，按审批版本及重置窗口认领，未完成任务回到首页 | `apps/server/bootstrap/standaloneAutomation.ts`、`apps/server/bootstrap/standaloneIdleQuota.ts`、`tests/phase2Domain.test.js` | fixture, phase2 |
| P2-D5 | 四桶隔离、审批合并、限量简报、精确报错召回、沉降、遗忘和受控升格 | `apps/server/bootstrap/standaloneExperience.ts`、`tests/typescript/p2Workspace.test.ts`、`tests/phase2Domain.test.js` | phase2, fixture |
| P2-D6 | 预警与晨报默认关闭，切号默认静默，显式提醒独立保留 | `apps/server/bootstrap/notificationPolicy.ts`、`packages/console/src/domains/settings/index.vue`、`tests/typescript/p2Notifications.test.ts` | phase2, domfinal, desktoptest |
| P2-D7 | 统一渠道收发与卡片，QQ 文本接入、示例网关双签审批及中英接入文档 | `packages/plugin-sdk/contracts/channelAdapterV1.ts`、`plugins/channel-example/index.ts`、`plugins/channel-qq/adapter/actions.ts`、`docs/channels/adapter-v1.en.md` | phase2, security |
| P2-D8 | 单 Hub 容器、离线签名安装与回滚、双语开发指南和原生打包工作流。容器及原生运行待外验 | `Dockerfile`、`docker-compose.yml`、`install.sh`、`install.ps1`、`.github/workflows/desktop-release.yml`、`tests/phase2Deployment.test.js` | fixture, pack, release, desktopbuild |

## 工程约束

| 编号 | 保证和验证对象 | 实现或测试入口 | 离线门禁 |
| --- | --- | --- | --- |
| P2-E1 | 不新增前端依赖，桌面在既有环境构建。核验与一期相比未改前端清单及锁文件 | `packages/console/package.json`、`clients/desktop-tauri/ui/package.json` | phase, desktopcheck, desktopbuild |
| P2-E2 | 共享层和桌面源码裸包只允许 Vue，产物模块表与摘要校验单份 Vue，含反例 | `scripts/check-boundaries.mjs`、`scripts/desktop-bundle.mjs`、`tests/r2Boundaries.test.js` | boundaries, desktopartifacts |
| P2-E3 | 双模式保留原入口，逐条对照基线测试和操作契约。旧壳及分期前端 API 文件已移除 | `docs/delivery/MIGRATION-MATRIX.md`、`packages/core/contracts/agentConsole.ts`、`tests/consoleFrontendSmoke.mjs` | phase, hub, smoke |
| P2-E4 | 公开错误和原因通过 PublicMessage 传递，校验双语键、非空译文、插值及公开码；兼容调用仍可读取旧字段 | `scripts/check-i18n.mjs`、`packages/core/contracts/agentConsole.ts`、`packages/console/src/lib/phase2Foundation.test.ts` | i18n, phase, domfinal |
| P2-E5 | 下划线划分内部编号。静态检查、浏览器正文与辅助属性共用规则。独立验证六个违规样本、两种语言的插件标题及徽章和 72 次标签切换 | `scripts/check-jargon.mjs`、`packages/console/src/lib/publicJargon.ts`、`packages/console/src/lib/pluginLabels.ts`、`tests/phase2Jargon.test.js`、`tests/phase2Browser.mjs` | phase, jargon, domfinal |
| P2-E6 | 宿主核验主体、角色、会话、焦点设备和修订号。会话列表、任务、经验与对话审批按作用域读取和写入 | `apps/server/bootstrap/standaloneWorkspaceSessions.ts`、`apps/server/bootstrap/standaloneWorkDispatcher.ts`、`tests/typescript/jarvisConsoleService.test.ts` | phase, phase2 |
| P2-E7 | 直播缓冲最多 32 个执行，单执行保留 32 个事件、32 KiB，另有限额的脱敏窗口。检查 SQLite、日志与浏览器存储 | `apps/server/bootstrap/liveSessionBroker.ts`、`tests/typescript/p2LiveRedaction.test.ts`、`tests/phase2Browser.mjs` | phase2, domfinal |
| P2-E8 | v2 协商能力，TS/Rust 同源生成，按 watchId、epoch、seq 续看，以额度限流并报告 live_gap | `protocol/v2/schema.json`、`protocol/v2/generated/device_protocol.rs`、`scripts/generate-device-protocol.mjs` | protocol, phase2 |
| P2-E9 | 简报一次领取，非回环要求 HTTPS，设备校验本机授权和程序摘要。固定只读 Codex 执行参数待真机复核 | `apps/server/bootstrap/standaloneDeviceV2.ts`、`clients/desktop-tauri/src-tauri/src/jobs.rs`、`tests/typescript/p2LiveCli.test.ts` | phase2, protocol |
| P2-E10 | 区分停止观看、请求中断和正式结算。直播状态不能替代租约回执，不确定执行待核实 | `apps/server/bootstrap/standaloneWorkDispatcher.ts`、`packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.ts` | phase2, security, r5Ext |
| P2-E11 | 规则单独审批，优先级 4，多窗口预留、交互留量及 12 路争用。额度未知、过期或冷却时跳过，禁止切到付费 API | `apps/server/bootstrap/standaloneIdleQuota.ts`、`apps/server/bootstrap/automationDispatcher.ts`、`tests/phase2Domain.test.js` | fixture, phase2 |
| P2-E12 | 按 quotaSubjectId 去重，分离期望档案与已确认状态。解除本地冷却不改变上游限制，场景选择保留在途请求绑定 | `apps/server/bootstrap/standaloneAccountPool.ts`、`apps/server/bootstrap/standaloneModelPool.ts`、`packages/console/src/domains/models/pool.ts` | fixture, phase, domfinal |
| P2-E13 | 六张 STRICT 表，偏好最多 10 条，单仓 30 条，相关性排序后简报最多 3 条且合计不超过 400 tokens。精确指纹最多一条，60 天或连续两次无用触发沉降 | `packages/core/storage-sqlite/storage/infrastructure/phase2Experience.ts`、`apps/server/bootstrap/standaloneExperience.ts`、`tests/phase2Domain.test.js` | phase2, fixture |
| P2-E14 | 主体遗忘事务覆盖六表、失败回滚与写入代次。主人显式升格走配置同步，禁止自动改动全局 CLI 设置 | `apps/server/bootstrap/cliConfigSync.ts`、`tests/typescript/p2Workspace.test.ts`、`tests/phase2Domain.test.js` | phase2, r7bExt |
| P2-E15 | 策略统一裁决后台触达，ask 先确认，晨报跨重启去重，桌面收受限状态 | `apps/server/bootstrap/notificationPolicy.ts`、`clients/desktop-tauri/src-tauri/src/transport.rs`、`tests/typescript/p2Notifications.test.ts` | phase2, desktoptest, desktopsmoke |
| P2-E16 | 来源验签与宿主票据分离，原私聊卡片绑定、一次性认领及回滚。外部网关独立运行 | `apps/server/bootstrap/channelApprovalActions.ts`、`plugins/channel-example/gateway.mjs`、`tests/typescript/p2ChannelAdapter.test.ts` | phase2, security |
| P2-E17 | 单 Hub、SQLite WAL、一次性建号和旧装保护。恢复夹具逐版运行 21 至 26 的备份与干净恢复 | `apps/server/bootstrap/containerSetupTicket.ts`、`scripts/core-recovery.mjs`、`tests/r0Recovery.test.js`、`tests/typescript/p2ContainerSetup.test.ts` | phase2, fixture, r5Ext |
| P2-E18 | 双语安装与贡献说明，离线签名包验证、升级回滚、CI 矩阵静态检查。构建、评测及日志与交付提交关联 | `README.md`、`README.en.md`、`CONTRIBUTING.en.md`、`tests/phase2Install.test.js`、`docs/delivery/verify-evidence.mjs` | fixture, pack, release, evaluation |

## 证据边界

1. Windows 运行 `verify:phase` 采用一期定义的环境选择规则。不可用的 POSIX、Linux、macOS、Redis、符号链接、外部发行目录及 Info-ZIP 文件会在日志开头列出。各套件复用部分用例，不能相加计算独立覆盖率。
2. 八域矩阵使用标准 Hub、新账户、本地 Chrome、两种语言和主题、1440/768/320 三档宽度。错误状态使用受控 503。历史兼容管理面板另做布局回归，部分文案仍是中文。API 池没有权威月预算数据时一直显示未知。
3. 直播链路由确定性的 Node 子进程、协议测试设备、真实回环 HTTP/WebSocket 和临时 SQLite 验证。浏览器另用生产页面及受控响应验证显示、停止和持久存储无测试标记。此项不验证真实 CLI 登录、原生应用或用户历史数据。设备未协商的能力不开放，普通 OneBot 文本不能作为审批按钮。
4. 安装测试使用本地临时密钥、签名的小型零依赖发行夹具和真实离线 npm，覆盖两种 Shell 的预演、校验失败、版本切换及回滚。发行门禁独立打包本仓完整运行制品。静态 Compose 和工作流检查不证明容器或原生应用已启动。
5. `docs/SECURITY_BASELINE.md` 与每个改变运行代码的二期提交同步更新。交付工具与文档可以独立提交。外部环境的实测结果必须另行记录，不能从本地成功码推断。

## 本地复核

从仓库根目录运行，要求 Node 24、Git、Windows PowerShell 5.1、Git Bash、本地 Chrome 和现有离线依赖。不得对开发仓的桌面依赖联接执行清理或安装。日志保存在忽略目录 `.build-p2/`，每道门禁对应 `<名称>.txt` 和 `<名称>.result`。额外的 Vitest JSON 用于逐项核对基准用例。浏览器报告在 `smoke/report.json`，八域截图在 `dom/`。插件中心另存 `dom/plugins.en-US.png`。核验时逐项比对命令的提交、时间及结果，校验两种语言的插件截图摘要。

已有交付包与记录时使用只读比对模式。核验会在证据目录内创建独立的临时裸仓以检查全历史，保留供复查。不会改动工作仓的分支或配置。

```powershell
git bundle verify ../shiloh-phase2.bundle
Get-FileHash -Algorithm SHA256 ../shiloh-phase2.bundle
node docs/delivery/verify-evidence.mjs --phase2 ../shiloh-phase2.bundle .build-p2
```

首次生成证据时，在干净的独立 Windows 检出中准备同一版本的离线依赖，先运行下列命令。执行器拒绝覆盖已有记录。生成记录后再用上面的比对模式复核。核验程序会对照原始日志、实际测试结果、发行清单和包内提交。请独立保留交付包与记录的 SHA-256，记录本身不提供发布者签名。

```powershell
$env:CHROME_PATH = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
node docs/delivery/run-phase2.mjs
git bundle create ../shiloh-phase2.bundle refs/heads/main refs/heads/feat/shiloh-platform-r0-r9 refs/heads/feat/shiloh-platform-phase2
node docs/delivery/verify-evidence.mjs --phase2 ../shiloh-phase2.bundle .build-p2 --record
```

记录文件 `.build-p2/shiloh-phase2-verification.json`、日志、评测和 `.release/<提交>/` 是本机伴随证据，不在 Git 历史内。独立复核时需保留这些目录的相对位置，或在新检出中重新运行门禁。旧版 `verify-evidence.mjs <一期证据目录> --logs` 用法保持可用。
