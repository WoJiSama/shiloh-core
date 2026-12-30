# P2 核心闭环治理交付报告

2026-12-30 · Windows · Node.js 24.14.0 · TypeScript 5.9.3 · 基线提交 `4ee6f77adaf2be983062f4c2f553283bdbd468d1`

本轮完成 16 个子项。八条指定命令均退出 0。控制台通过 559 项，后端定向回归通过 2,204 项、失败 0 项、跳过 1 项。另有 90 个后端文件未满足执行条件。测试文件、阻塞原因和工作区变更均在本文逐项列出。未提交 Git 变更。

[逐项交付](#scope) · [迁移与恢复](#recovery) · [验证命令](#checks) · [未执行与待办](#limitations) · [工作区核验](#integrity) · [完整变更清单](#files) · [定向测试清单](#inventory)

<a id="scope"></a>

## 逐项交付

| 编号 | 运行行为与验收要点 |
| --- | --- |
| S1.1 | `jarvis_memory_remember` 限同 Agent、精确作用域、类别和主体。归一化正文精确命中时省去向量调用，否则比较同模型等维向量，余弦相似度 ≥ 0.92 视为重复。事务复查删除代次，命中返回原 ID、刷新更新时间并保留原有效期。新条目接受整数 `expiresInDays` 1–3650。 |
| S1.2 | 内核与标准平台按召回顺序注入。正文每条最多 280 个 UTF-16 码元，记忆块含标题、换行、分隔符与省略号最多 1,200 个，不拆开代理对。 |
| S1.3 | 回合追踪详情显示记忆 ID、RRF、向量及 BM25 分数、实际注入路径、截断标记和激活或受抑制的人设扩展。受检 ID 才能跳转 `/memory?id=…`，目标页重新核验可见性。 |
| S1.4 | 持续性偏好词约束兜底提取。两套存储都按归一化内容去重，每 Agent 50 条含停用项。超限先淘汰最旧自动样例，全手动时明确拒绝。写入、撤回、遗忘和删除使缓存失效，30 秒兜底刷新。界面补齐范围、人设、备注和来源，切换启用不再回传 `sourceMessageId`，自动主人样例不能改到公开群。 |
| S1.5 | 提醒使用稳定的 `occurrenceAt` 标识原排期。同一排期先展示一行时间线，再按版本更新回执，支持 SSE 更新和断线重放。明确失败的渠道在 60 秒、300 秒后重试，含首次最多三次。跳过成功渠道，结果不明转 `unknown` 待核实。周期提醒耗尽次数后暂停并告警。移动推送成功后才登记成功去重。 |
| S1.6 | 独立与标准平台晨报从计划本地时间起补发 120 分钟，到达窗口终点即跳过。跨午夜仍按计划日去重，逐渠道记录回执。明确失败有限重试，未知结果冻结，关闭宿主时等待在途投递。 |
| S1.7 | `kick` 仅作协议兼容，界面统一为“禁言并尝试撤回，通知主人复核”。群治理模型共用每分钟 10 次、最大并发 2 的限额，超限即时使用本地模板。没有踢人操作。 |
| S2.1 | 双宿主共用记忆接口。支持有效 Web 或工作区会话、状态、关键词、ID、分页和手动整理。展示活跃总量、缺失向量数和最拥挤作用域相对 500 条软配额的水位。控制台搜索使用 `touchAccess: false`。两套存储向量候选最多 200 条，保留独立关键词命中。仅可恢复仍有效、可见的归档，替代历史只读，脱敏记录不可见。每次补向量至多 20 条，要求主人登录、明确确认、出机授权和提交时复核。 |
| S2.2 | QQ 主人私聊工作消息照常保存，长期 `episode` 过滤不足 4 个有效字符或只有符号、表情的内容，按原始创建时间加 30 天过期，重投不延长。整理开关和空闲阈值在设置中可调，界面按分钟换算 `idleThresholdMs`。标准平台旧配置须显式开启自动整理。 |
| S2.3 | 口吻按人设、范围、场景相关性、手动优先排序。动态样例放入本轮参考资料，保持静态提示前缀稳定，兼容未装配人设目录的宿主。 |
| S2.4 | 独立宿主按绑定持久化挑战和 30 天审计，按群查看。手动放行、取消验证并移出待验证列表均核验绑定、挑战 ID 和时效，消费挑战并记审计。广告规则按行编辑，支持包含、`exact:` 与受限 `regex:`。正则限平坦序列及至多一个有界重复。白名单仅豁免刷屏和广告。 |
| S2.5 | `/tasks` 内提供提醒与承诺列表、取消、重试和核实。双宿主校验主体和版本。仅明确投递失败的低风险主人提醒可重试，排除审批、设备动作、事件延迟执行、迁移记录和未知结果。核实需确定结果和证据摘要。每 6 小时巡检超过 90 天的普通终态，保留核实记录及防重放摘要。 |
| S3.1 | `goalsApi.ts` 拆为 `governanceApi.ts`、`vibeSamplesApi.ts`、`turnTracesApi.ts`，同步组件和测试，移除旧入口。 |
| S3.2 | 删除 8 个单纯转发的宿主文件，调用方改用实际实现。保留原架构检查和三条生产入口。 |
| S3.3 | 删除 `recordOwnerReplied` 的调用和接口，两套存储同步。运行时只依赖 `energy` 与 `mood`，历史持久化结构保留。 |
| S3.4 | `PROGRESSIVE_TOOL_DISCOVERY_THRESHOLD` 保持 31，精简工具说明，统一复用记忆管理、承诺校验、时间线回执和通知窗口逻辑。同步 [RULES.md](../../RULES.md) 及 [安全基线](../SECURITY_BASELINE.md)。 |

### 控制台入口与权限

- 记忆读取走 `GET /api/jarvis/memories`。状态切换走 `PATCH /api/jarvis/memories/:id/status`，整理和补齐分别走 `POST /api/jarvis/memories/consolidate` 与 `POST /api/jarvis/memories/backfill`。补齐要求 `confirmed: true`，受撤权、遗忘、范围和有效期检查约束。
- 承诺读取走 `GET /api/jarvis/commitments`。`POST /api/jarvis/commitments/:id/{cancel,retry,reconcile}` 均要求 `expectedVersion`。核实仅接受 `unknown`，主体由宿主确定，保留 SHA-256 证据摘要。
- 群治理读取走 `GET /api/jarvis/governance/status?groupId=…`，不向浏览器返回验证码。`POST /api/jarvis/governance/challenges/resolve` 只允许放行或取消验证。
- 标准平台工作器只领取宿主显式标记 `platformDispatch: true` 且属于当前主人的低风险提醒。导入或旧记录不自动取得派发权限，未增加通用创建或重放接口。

<a id="recovery"></a>

## 迁移与恢复

| 范围 | 变更及兼容性 |
| --- | --- |
| 统一 SQLite v29 | 追加 `qq_group_governance`，新建 `qq_governance_audit`、`qq_pending_challenges` 及按绑定、群、时间、过期时间查询的索引。 |
| 统一 SQLite v30 | 追加 `reliable_owner_delivery`。`unified_commitments` 增加 `occurrence_at` 和终态清理索引，新建 `commitment_retired_keys`、`notification_attempts`。保留原 `notification_deliveries` 六列结构。 |
| 历史兼容 | v1–v28 原文保留。前八条迁移按 `tests/helpers/p3MigrationFixture.mjs` 同口径计算的 SHA-256 为 `6a71cfcedb1577cb803c5df4b800134f1aca72a710fa0119d4a91377c67049a6`。没有删除服役中的活记忆或群文化表。 |
| 平台 SQL | 平台独立账本仍为 v34。复用现有承诺、对账和通知记录，无需 v35。未改参与 v28 校验的 `memoryTables`。两个存储都保留对账凭证并阻止已清理标识重放。 |
| 恢复工具 | `scripts/core-recovery.mjs` 将统一库上限从 26 调整到 30，检查连续版本及对应结构。`scripts/lib/platform-recovery.mjs` 按独立账本验证平台表，将未投递及派发中的 `delivered_ms` 值 0、−2 冻结为 −1。 |
| 重启与离线恢复 | 正常重启恢复仍有效的挑战和允许重试的投递。离线恢复清空待验证挑战，冻结未确认承诺及未完成投递，避免恢复后重复执行。 |

恢复验证包含 `r0Recovery`、`p3Recovery`、`p3Migration` 和 8 份涉及统一库版本的 TypeScript 测试。后者覆盖设备、远程操作、工具与整理器、活记忆、长期记忆、记忆边界、统一存储端到端、工作记忆与承诺。

<a id="checks"></a>

## 验证命令与结果

以下统计引用每条命令最终一次完成的结果。后端定向总数仅合并主批次、PC 工具和产物测试，未重复计入必须通过套件、边界命令或专项复测。Windows 通过 `npm.cmd` 调用 npm。

| 命令 | 退出码 | 最终结果 |
| --- | --- | --- |
| `npm run backend:typecheck` | 0 | 后端和测试配置均通过 `tsc --noEmit` |
| `npm run console:check` | 0 | `vue-tsc --noEmit` 通过 |
| `npm run test:boundaries` | 0 | 后端依赖边界通过，9 项测试通过，`protocol:check` 通过 |
| `npm run backend:build` | 0 | 后端构建 3,636 个文件 |
| `npm run console:build` | 0 | 前端构建通过，产物清单含 182 个文件 |
| `npm run console:test` | 0 | 54 个文件，559 项通过 |
| `npm run test:must-pass` | 0 | 5 个文件，55 项中 54 项通过、1 项跳过 |
| `npm run test:artifacts` | 0 | `backendArtifacts.test.js` 单独运行，11 项通过 |
| `node node_modules/typescript/bin/tsc -p tsconfig.backend-tests.json --outDir .build-p2-targeted` | 0 | 定向测试编译通过，编译输出完整性核验通过 |
| `node reports/p2-verification/targeted.mjs all` | 0 | 216 个文件，2,177 项中 2,176 项通过、1 项跳过，0 失败，0 取消 |
| `node reports/p2-verification/targeted.mjs pc` | 0 | 隔离运行 `phase10PcToolsV2.test.ts`，17 项通过，未挂起 |
| 定向脚本的修正复测 | 0 | 6 个文件，29 项通过，已包含在最终批次内 |
| `verifyBackend(undefined, {source: true})` 及 `verifyConsole(undefined, {source: true})` | 0 | 使用 `scripts/lib/build-support.mjs` 复核源码指纹及所有构建产物，均与清单匹配 |
| `git diff --check`、`git diff --cached --check`、`git ls-files -u` | 0 | 无空白错误、无未合并索引项。Git 对部分 LF 文件给出后续检出可能转换为 CRLF 的提示，未执行格式化或重新检出。 |

后端实际发现 908 个文件，按本轮范围选入 308 个。环境满足的 218 个文件全部执行，其中 JavaScript 76 个、TypeScript 142 个。共计 2,205 项，2,204 项通过、1 项跳过。44 个新增或修改的后端测试文件都纳入了选择，其中 43 个执行，另 1 个需要 Redis。前端新增的 `p2MemoryManagementUi.test.ts` 和 `commitmentPanel.test.ts` 均已执行。按本轮约定未运行全部 908 个文件的 `npm run backend:test`。

定向脚本复用了仓库的 `discoverBackendTests`、`missingBackendCapabilities`、`verifyCompiledBackendTests` 和 `runBackendTestFiles`。主批次并发 4、超时 600 秒，PC 批次并发 1、超时 90 秒。测试运行使用进程级工作区临时目录、当前仓库 Git 安全目录和本机 Chrome 路径。前端构建首次遇到 Git 目录归属提示，在当前进程指定仓库后重跑通过，没有改全局配置。

临时脚本和原始日志随本轮验证目录清理。文末保留最终文件名单，可按单个或多个 `--file` 参数交给仓库测试器复跑。例如核验三份新增后端测试可执行

```powershell
node scripts/backend-test.mjs --file tests/typescript/p2MemoryManagement.test.ts --file tests/typescript/p2DeliveryIntegration.test.ts --file tests/typescript/ownerCommitments.test.ts
```

### 九类专项回归

| 范围 | 代表性测试 | 核验重点 |
| --- | --- | --- |
| 记忆写入及检索 | `p2MemoryManagement`、`sqliteLongTermMemory`、`p3Memory`、`phaseDToolsAndConsolidator` | 同范围去重、删除代次、TTL、独立关键词命中、向量候选上限 |
| 记忆运维及权限 | `p3OwnerData`、`p2MemoryManagementUi`、`waveR1ConsoleSecurity`、`sqliteMemoryBoundary` | 会话与状态过滤、缺失向量、补齐确认、撤权和归档恢复 |
| 回合预算与追踪 | `p2DeliveryIntegration`、`p3Conversation`、`wp4ParticipationAndClassifier`、`wp6TurnTraceAndEval` | 限额边界、标点与代理对、注入标记、追踪脱敏和时间线重放 |
| 口吻与人设 | `sqliteLivingMemory`、`phase3RuntimeWiring`、`waveR2PersonaAndRuntime`、`personaExtensions` | 样例去重、容量、来源权限、缓存和静态前缀 |
| 提醒及移动推送 | `jarvisConsoleService`、`jarvisOwnerBridge`、`mobileCompanion`、`r0CommitmentSafety` | 首次显示、单行更新、投递确认、重试与未知结果 |
| 晨报与渠道 | `p2Notifications`、`p2DeliveryIntegration`、`p2ChannelAdapter`、`p3ChannelGateway` | 跨日补发、超窗、分渠道确认、重启与并发领取 |
| QQ 群治理 | `phase9GroupGovernance`、`phase9AutonomyAndReflection`、`qqAgentKernelRouter`、`qqExtensionBridgeAndSettings` | 令牌与并发控制、绑定隔离、规则、挑战、审计和手动处理 |
| 承诺运维与清理 | `ownerCommitments`、`sqliteWorkingAndCommitments`、`commitmentPanel`、`p2DeliveryIntegration` | 两套存储的取消、受限重试、凭证保留、平台领取授权 |
| 迁移、入口及边界 | `r0Recovery`、`p3Recovery`、`p3Migration`、`r1StandardHost`、`r2Boundaries`、`backendArtifacts` | 正常启动、离线冻结、迁移兼容、生产入口依赖和可迁移构建产物 |

回归中同步维护了两项既有断言。`phase2Jargon.test.js` 按已有的正整数 E 编号规则断言，`wsDeviceV2Server.test.ts` 按 `receipt_ack` 类型查找回执样本，避免依赖协议样本的排列顺序。未放宽术语规则、架构边界或协议检查。

<a id="limitations"></a>

## 未执行与待办

- **跳过 1 项**。`tests/r0Recovery.test.js` 中的真实 Redis RDB 校验需要 `SHILOH_RECOVERY_TEST_REDIS_CHECK_RDB` 指向兼容的 `redis-check-rdb`。必须通过套件和主回归遇到同一项跳过，只计一次。
- **90 个文件未执行**。Windows 缺少 POSIX 用户和组身份的文件有 81 个，需要 Redis 的有 43 个，需要文件符号链接权限的有 5 个，依赖 Info-ZIP 的有 1 个。各条件存在重叠，文末按文件列出全部依赖。受影响的改动文件为 `tests/typescript/qqMediaRelayAndKernelTools.test.ts`，已通过类型检查，运行需 Redis。
- **后续工作**。若需补全环境覆盖，应在具备对应权限与依赖的环境复跑清单并提供真实 RDB 校验工具。`energy` 暂无自然恢复逻辑，按约定保留原语义。此次验证覆盖本地自动化和测试夹具，未向真实 QQ 群或主人设备投递消息。

<a id="integrity"></a>

## 工作区核验

文件归属以开工前工作区的 2,946 个文件内容为基线，包含未跟踪且未忽略的文件。相对该基线，程序、测试和规则文档新增 22 个、修改 107 个、删除 9 个。计入本文后共新增 23 个、修改 107 个、删除 9 个，共 139 个路径。

- 开工前 `git status --short -uall` 有 177 条记录。其中 92 个已有改动文件内容逐字节一致，36 处既有删除保持删除，另 49 个路径与本轮共用。唯一的状态转换是按计划拆分后移除 `packages/console/src/lib/goalsApi.ts`。共用路径在下文以星号标出。
- `HesperaMark`、README、Hespera 资源、图标（含 `apple-touch-icon.png`）及 `clients/desktop-tauri` 等 83 个文件逐个 SHA-256 一致。移除新增迁移片段进行内存比对后，`sqliteMigrations.ts` 与开工前文件一致。`shared.ts` 扣除授权回调的改动后亦与基线一致。
- 仅清理本轮使用的 `.build-tests-delivery`、`.build-tests-sol-c`、`.build-p2-targeted` 和 `reports/p2-verification/`。未发现 `.p2-memory-verification`。保留开工前已有的 `.build-test-roots-hmhUVH`、`.build-test-roots-wlq9fZ`、`.build-tests-iHueSB` 和 `.build-tests-qnL2nN`，保留正常构建产物及原有报告。

以下汇总摘要按相对路径升序排列。每行由文件的 SHA-256 小写十六进制值、两个空格、使用正斜杠的相对路径以及一个 LF 构成，再对全部行的 UTF-8 字节计算 SHA-256。文件哈希直接使用磁盘字节。为避免自引用，本轮现存变更摘要不含本文。

| 文件集合 | SHA-256 汇总摘要 |
| --- | --- |
| 开工前 2,946 个文件 | `04988335e32c4f446ef0d7563ac3071fd6222f22b3175eef34d37d0243d8565a` |
| 83 个保护文件，开工前与交付时相同 | `3ec0e07e6bd5c41111cb52a2dea7eca63008c33f9df531ff1521e62c3aabfbe3` |
| 92 个未触及的既有改动文件 | `2fb019e743806f8c507acdde1d31ab2ea6a730859d230df9ad4148dfabb3a73c` |
| 本轮现存的 129 个新增或修改文件 | `2c14e4a1f7a6c6f587ad844a082711a54ae8e510acf9b11e1fb48aff276fffe2` |

<a id="files"></a>

## 完整变更清单

每行一个仓库相对路径。`*` 标注开工前已修改、本轮继续编辑或按计划拆分删除的路径。其余既有改动不计入本清单。

### 新增 23 个

```text
  apps/server/bootstrap/notificationDelivery.ts
  apps/server/bootstrap/ownerCommitmentConsole.ts
  apps/server/bootstrap/ownerCommitments.ts
  apps/server/bootstrap/ownerMemoryManagement.ts
  apps/server/bootstrap/ownerTimeline.ts
  apps/server/bootstrap/platformMemoryOperations.ts
  apps/server/bootstrap/platformNotifications.ts
  apps/server/bootstrap/platformReminders.ts
  docs/delivery/P2-CORE-GOVERNANCE.md
  packages/console/src/domains/tasks/CommitmentPanel.vue
  packages/console/src/domains/tasks/commitmentApi.ts
  packages/console/src/domains/tasks/commitmentPanel.test.ts
  packages/console/src/lib/governanceApi.ts
  packages/console/src/lib/p2MemoryManagementUi.test.ts
  packages/console/src/lib/turnTracesApi.ts
  packages/console/src/lib/vibeSamplesApi.ts
  packages/core/contracts/modules/storage/domain/commitmentManagement.ts
  packages/core/storage-sqlite/storage/infrastructure/sqliteGroupGovernanceStore.ts
  packages/plugin-sdk/modules/storage/domain/longTermMemoryMatching.ts
  packages/plugin-sdk/modules/storage/domain/vibeSamples.ts
  tests/typescript/ownerCommitments.test.ts
  tests/typescript/p2DeliveryIntegration.test.ts
  tests/typescript/p2MemoryManagement.test.ts
```

### 修改 107 个

```text
  RULES.md
  apps/server/bootstrap/localConsoleHost.ts
  apps/server/bootstrap/notificationPolicy.ts
  apps/server/bootstrap/platformChannels.ts
  apps/server/bootstrap/platformConversation.ts
  apps/server/bootstrap/platformHub.ts
  apps/server/bootstrap/platformModels.ts
* apps/server/bootstrap/platformOwnerData.ts
  apps/server/bootstrap/platformPreferences.ts
* apps/server/bootstrap/standaloneAgent.ts
* apps/server/bootstrap/standaloneAgentConsoleJarvis.ts
* apps/server/bootstrap/standaloneAgentConsolePhase8.ts
* apps/server/bootstrap/standaloneAgentConsolePhase9.ts
* apps/server/bootstrap/standaloneJarvisRuntime.ts
* apps/server/core/index.ts
* apps/server/modules/kernel/infrastructure/jarvisBuiltinTools.ts
* apps/server/modules/kernel/infrastructure/v2AgentEvaluation.ts
  apps/server/modules/persona/domain/kernelPersonaPrompt.ts
* apps/server/modules/storage/infrastructure/jarvisSettingsStore.ts
* docs/SECURITY_BASELINE.md
* packages/console/src/components/JarvisSettingsPanel.vue
  packages/console/src/components/ShilohGroupGovernancePanel.vue
  packages/console/src/components/ShilohMemoryPanel.vue
  packages/console/src/components/ShilohTurnTracesPanel.vue
  packages/console/src/components/ShilohVibeSamplesPanel.vue
  packages/console/src/domains/tasks/index.vue
* packages/console/src/lib/jarvisPhase7Ui.test.ts
* packages/console/src/lib/jarvisPhase9Ui.test.ts
  packages/console/src/lib/memoryApi.ts
  packages/console/src/pages/JarvisChatPage.vue
  packages/console/src/shared-ui/messages/tasks.ts
  packages/core/butler/memory/domain/livingMemoryExtraction.ts
* packages/core/butler/memory/infrastructure/butlerMemoryConsolidator.ts
* packages/core/contracts/agentConsole.ts
  packages/core/control-plane/channels/infrastructure/remoteChannelAdapter.ts
* packages/core/control-plane/events/infrastructure/jarvisOwnerBridge.ts
  packages/core/control-plane/events/infrastructure/proactiveScheduler.ts
  packages/core/control-plane/mobile/infrastructure/mobilePushRouter.ts
  packages/core/kernel/infrastructure/agentKernel.ts
  packages/core/kernel/infrastructure/turnTraceStore.ts
  packages/core/storage-sql/memory/infrastructure/commitments.ts
* packages/core/storage-sql/memory/infrastructure/living.ts
  packages/core/storage-sql/memory/infrastructure/longTerm.ts
* packages/core/storage-sql/memory/infrastructure/memory.ts
* packages/core/storage-sql/memory/infrastructure/shared.ts
  packages/core/storage-sql/memory/infrastructure/working.ts
  packages/core/storage-sqlite/storage/infrastructure/sqliteCommitmentStore.ts
* packages/core/storage-sqlite/storage/infrastructure/sqliteLivingMemoryStore.ts
  packages/core/storage-sqlite/storage/infrastructure/sqliteLongTermMemoryStore.ts
* packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.ts
* packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.ts
  packages/plugin-sdk/contracts/agentKernel.ts
  packages/plugin-sdk/contracts/butlerAutonomy.ts
  packages/plugin-sdk/contracts/channelAdapterV1.ts
* packages/plugin-sdk/contracts/jarvisSettings.ts
  packages/plugin-sdk/contracts/jarvisWeb.ts
* packages/plugin-sdk/contracts/livingMemory.ts
  packages/plugin-sdk/contracts/mobileCompanion.ts
  packages/plugin-sdk/contracts/unifiedStorage.ts
  packages/plugin-sdk/modules/kernel/domain/turnClassifier.ts
  plugins/channel-qq/modules/qqChannel/domain/qqGroupGovernancePolicy.ts
  plugins/channel-qq/qqAgentKernelRouter.ts
  plugins/channel-qq/qqGroupGovernanceEngine.ts
* plugins/persona-living/builtinPersonaExtensions.ts
  scripts/core-recovery.mjs
* scripts/lib/platform-recovery.mjs
  tests/p3Recovery.test.js
  tests/phase2Jargon.test.js
  tests/r0Recovery.test.js
* tests/typescript/devicePersistenceAndDualRole.test.ts
* tests/typescript/jarvisConsoleService.test.ts
  tests/typescript/jarvisOwnerBridge.test.ts
* tests/typescript/mcpBridgeAndMultimodal.test.ts
* tests/typescript/mobileCompanion.test.ts
  tests/typescript/p2Notifications.test.ts
  tests/typescript/p3Conversation.test.ts
* tests/typescript/p3Memory.test.ts
* tests/typescript/p3OwnerData.test.ts
  tests/typescript/personaExtensions.test.ts
* tests/typescript/phase10HubMoodAndStream.test.ts
* tests/typescript/phase3RuntimeWiring.test.ts
* tests/typescript/phase9AutonomyAndReflection.test.ts
  tests/typescript/phase9GroupGovernance.test.ts
  tests/typescript/phaseBSoulIntegration.test.ts
* tests/typescript/phaseCVoiceIntegration.test.ts
* tests/typescript/phaseDToolsAndConsolidator.test.ts
  tests/typescript/qqAgentKernelRouter.test.ts
* tests/typescript/qqExtensionBridgeAndSettings.test.ts
  tests/typescript/qqImageAttachmentSafety.test.ts
  tests/typescript/qqMediaRelayAndKernelTools.test.ts
  tests/typescript/qqPhaseAIntegration.test.ts
* tests/typescript/remoteOpsPolicy.test.ts
* tests/typescript/sqliteLivingMemory.test.ts
* tests/typescript/sqliteLongTermMemory.test.ts
* tests/typescript/sqliteMemoryBoundary.test.ts
* tests/typescript/sqliteUnifiedStorageE2E.test.ts
* tests/typescript/sqliteWorkingAndCommitments.test.ts
  tests/typescript/v2ToolAndTurnAlerting.test.ts
  tests/typescript/voiceSession.test.ts
* tests/typescript/waveR1ConsoleSecurity.test.ts
  tests/typescript/waveR1IngressAndRecall.test.ts
* tests/typescript/waveR2PersonaAndRuntime.test.ts
  tests/typescript/waveR4LegacyShutdownAndExtensions.test.ts
  tests/typescript/wp2KernelHardening.test.ts
  tests/typescript/wp4ParticipationAndClassifier.test.ts
* tests/typescript/wp6TurnTraceAndEval.test.ts
  tests/typescript/wsDeviceV2Server.test.ts
```

### 删除 9 个

```text
  apps/server/modules/devices/infrastructure/shilohMoodService.ts
  apps/server/modules/extensions/infrastructure/qqExtensionBridge.ts
  apps/server/modules/persona/infrastructure/builtinPersonaExtensions.ts
  apps/server/modules/persona/infrastructure/personaExtensionPipeline.ts
  apps/server/modules/qqChannel/infrastructure/qqAgentKernelRouter.ts
  apps/server/modules/qqChannel/infrastructure/qqGroupGovernanceEngine.ts
  apps/server/modules/voice/infrastructure/openaiVoiceProviders.ts
  apps/server/modules/voice/infrastructure/voiceSessionController.ts
* packages/console/src/lib/goalsApi.ts
```

<a id="inventory"></a>

## 定向测试清单

下表按文件名匹配约定的专项前缀。其余行涵盖其他关联测试。通过与跳过的用例数见验证命令表。

| 文件名前缀 | 已运行文件 | 环境阻塞文件 |
| --- | --- | --- |
| `r0Recovery*` | 1 | 0 |
| `p3*` | 32 | 0 |
| `phase*` | 18 | 0 |
| `wave*` | 8 | 0 |
| `wp*` | 5 | 0 |
| `sqlite*` | 5 | 0 |
| `jarvis*` | 12 | 0 |
| `qq*` | 30 | 8 |
| `platform*` | 1 | 0 |
| `standaloneAgent*` | 9 | 72 |
| 其他关联测试 | 97 | 10 |
| **合计** | **218** | **90** |

### 未执行的 90 个文件

每个文件仅列一次。POSIX 指 Unix 用户及组身份，Redis 指可执行的 `redis-server`，符号链接指文件符号链接创建权限（本机返回 `EPERM`）。

| 文件 | 缺少的环境条件 |
| --- | --- |
| `tests/agentCommitmentAccounts.test.js` | POSIX、Redis |
| `tests/agentConversationMemory.test.js` | Redis |
| `tests/agentConversationMemoryCleanupRuntime.test.js` | Redis |
| `tests/agentDeferredActionMigration.test.js` | POSIX、Redis |
| `tests/agentDeferredActionRuntime.test.js` | POSIX、Redis |
| `tests/agentGroupMemory.test.js` | Redis |
| `tests/agentGroupModerationRecovery.test.js` | Redis |
| `tests/agentMemoryPrivacy.test.js` | POSIX、Redis |
| `tests/agentTaskSchedulingV1.test.js` | Redis |
| `tests/commitmentCleanup.test.js` | POSIX、Redis |
| `tests/qqGiftDelivery.test.js` | POSIX、Redis |
| `tests/qqGroupLogBridge.test.js` | POSIX、符号链接 |
| `tests/qqGroupLogDelivery.posix.test.js` | POSIX |
| `tests/qqMediaRelayBridge.test.js` | POSIX |
| `tests/qqMediaRelayIntegration.test.js` | POSIX |
| `tests/qqRequesterArchiveBridge.test.js` | POSIX |
| `tests/qqRequesterArchiveDelivery.posix.test.js` | POSIX |
| `tests/standaloneAgentArchiveMigration.symlink.test.js` | 符号链接 |
| `tests/standaloneAgentArchiveMigration.test.js` | Redis |
| `tests/standaloneAgentArchiveMigrationCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentArchiveMigrationIntegration.test.js` | POSIX、Redis |
| `tests/standaloneAgentBilibiliQuality.test.js` | POSIX |
| `tests/standaloneAgentBilibiliQualityCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentBilibiliQualityStartup.test.js` | POSIX |
| `tests/standaloneAgentConfigCandidate.test.js` | POSIX |
| `tests/standaloneAgentConfigDatabase.test.js` | POSIX |
| `tests/standaloneAgentConfigObservation.test.js` | POSIX |
| `tests/standaloneAgentConfigRecoveryCli.test.js` | POSIX |
| `tests/standaloneAgentConfigSources.test.js` | POSIX、符号链接 |
| `tests/standaloneAgentConfigTransaction.test.js` | POSIX |
| `tests/standaloneAgentConsoleAuth.test.js` | POSIX、符号链接 |
| `tests/standaloneAgentConsoleCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentConsoleConfig.test.js` | POSIX |
| `tests/standaloneAgentConsoleConfiguration.test.js` | POSIX |
| `tests/standaloneAgentConsolePersistence.test.js` | POSIX |
| `tests/standaloneAgentConsolePersistenceStartup.test.js` | POSIX、Redis |
| `tests/standaloneAgentDeferredConfig.test.js` | POSIX |
| `tests/standaloneAgentDeferredMigration.test.js` | POSIX、Redis |
| `tests/standaloneAgentDevelopmentModelCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentDiagnosticsCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentDiagnosticsConfig.test.js` | POSIX |
| `tests/standaloneAgentDiceCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentDiceConfig.test.js` | POSIX |
| `tests/standaloneAgentDiceEngineStartup.test.js` | POSIX |
| `tests/standaloneAgentDiceStartup.test.js` | POSIX |
| `tests/standaloneAgentDouyinRelayCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentExcelConfig.test.js` | POSIX |
| `tests/standaloneAgentFilesConfig.test.js` | POSIX |
| `tests/standaloneAgentGamesConfig.test.js` | POSIX |
| `tests/standaloneAgentGithub.test.js` | POSIX、Redis |
| `tests/standaloneAgentGroupControlCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentGroupLogCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentHistory.test.js` | POSIX、Redis |
| `tests/standaloneAgentHistoryConfig.test.js` | POSIX |
| `tests/standaloneAgentImageSearchCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentImageSearchConfig.test.js` | POSIX |
| `tests/standaloneAgentImagesConfig.test.js` | POSIX |
| `tests/standaloneAgentInteractionsCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentInteractionsConfig.test.js` | POSIX |
| `tests/standaloneAgentInteractionsStartup.test.js` | POSIX |
| `tests/standaloneAgentMagnetSearch.test.js` | POSIX |
| `tests/standaloneAgentMcp.test.js` | POSIX、Redis |
| `tests/standaloneAgentMcpConfig.test.js` | POSIX |
| `tests/standaloneAgentMediaRelay.test.js` | POSIX |
| `tests/standaloneAgentMediaRelayCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentMediaRelayConfig.test.js` | POSIX |
| `tests/standaloneAgentMembers.test.js` | POSIX、Redis |
| `tests/standaloneAgentModrinth.test.js` | POSIX、Redis |
| `tests/standaloneAgentMusicConfig.test.js` | POSIX |
| `tests/standaloneAgentMusicExtraction.test.js` | POSIX、Redis |
| `tests/standaloneAgentMusicExtractionConfig.test.js` | POSIX |
| `tests/standaloneAgentObserve.test.js` | POSIX、符号链接 |
| `tests/standaloneAgentPipeline.test.js` | Redis |
| `tests/standaloneAgentPixivConfig.test.js` | POSIX |
| `tests/standaloneAgentPixivRelayCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentQqActionsCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentRendering.test.js` | POSIX、Redis |
| `tests/standaloneAgentRenderingConfig.test.js` | POSIX |
| `tests/standaloneAgentTextTriggerCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentTextTriggerConfig.test.js` | POSIX |
| `tests/standaloneAgentTools.test.js` | POSIX、Redis |
| `tests/standaloneAgentToolsConfig.test.js` | POSIX |
| `tests/standaloneAgentTorrentCli.test.js` | POSIX、Redis、Info-ZIP |
| `tests/standaloneAgentVideoAnalysisConfig.test.js` | POSIX |
| `tests/standaloneAgentVideoSearchConfig.test.js` | POSIX |
| `tests/standaloneAgentVideoSearchStartup.test.js` | POSIX |
| `tests/standaloneAgentVoiceConfig.test.js` | POSIX |
| `tests/standaloneAgentXiaohongshuRelayCli.test.js` | POSIX、Redis |
| `tests/standaloneAgentYoutubeRelayCli.test.js` | POSIX、Redis |
| `tests/typescript/qqMediaRelayAndKernelTools.test.ts` | Redis |

### 已执行的 218 个文件

<details>
<summary>JavaScript · 76 个文件</summary>

```text
tests/agentDeferredActionExecutor.test.js
tests/agentDeferredActionPoke.test.js
tests/agentGroupMemoryModel.test.js
tests/agentTextQqActions.test.js
tests/agentUnifiedChat.test.js
tests/backendArtifacts.test.js
tests/commitmentCompiled.test.js
tests/commitmentDurability.test.js
tests/groupModerationManager.test.js
tests/groupModerationOverlong.test.js
tests/memoryReliabilityRegression.test.js
tests/migrationTooling.test.js
tests/p35Pet.test.js
tests/p35TransportSecurity.test.js
tests/p3Hub.test.js
tests/p3Migration.test.js
tests/p3NativeHeadless.test.js
tests/p3Recovery.test.js
tests/p3Rehearsal.test.js
tests/p3WorkflowCommand.test.js
tests/personaFeedbackManager.test.js
tests/personaLibrary.test.js
tests/personaMoods.test.js
tests/personaOutputAdapters.test.js
tests/personaPromptCharacterization.test.js
tests/personaReplay.test.js
tests/personaReplyGuardParity.test.js
tests/personaSnapshot.test.js
tests/phase2Deployment.test.js
tests/phase2Domain.test.js
tests/phase2Install.test.js
tests/phase2Jargon.test.js
tests/platformIdentity.test.js
tests/promptLayers.test.js
tests/qqActionsCompiled.test.js
tests/qqApiBoundary.test.js
tests/qqAudioFileDelivery.test.js
tests/qqBilibiliAuthDelivery.test.js
tests/qqDicePrivateDelivery.test.js
tests/qqFileDelivery.test.js
tests/qqGroupLogDelivery.test.js
tests/qqInteractionDelivery.test.js
tests/qqMediaDelivery.test.js
tests/qqMediaRelayDelivery.test.js
tests/qqMediaShare.test.js
tests/qqMemberToolsCompiled.test.js
tests/qqMessageDelivery.test.js
tests/qqMessageVideo.test.js
tests/qqModelBinding.test.js
tests/qqMusicDelivery.test.js
tests/qqMusicShare.test.js
tests/qqNativeBinding.test.js
tests/qqQzoneProvider.test.js
tests/qqRedPacket.test.js
tests/qqRequesterArchiveDelivery.test.js
tests/qqVideoCardDelivery.test.js
tests/r0Recovery.test.js
tests/r0Streaming.test.js
tests/r1StandardHost.test.js
tests/r2Boundaries.test.js
tests/r5Enrollment.test.js
tests/r5ExtNodes.test.js
tests/r8Hub.test.js
tests/reminderCompiled.test.js
tests/standaloneAgentConsole.test.js
tests/standaloneAgentConsoleManagement.test.js
tests/standaloneAgentConsoleServices.test.js
tests/standaloneAgentConsoleTopology.test.js
tests/standaloneAgentDiagnosticsStartup.test.js
tests/standaloneAgentDiceEngineConfig.test.js
tests/standaloneAgentForgetOperations.test.js
tests/standaloneAgentQqActionsConfig.test.js
tests/standaloneAgentWorkspace.test.js
tests/standaloneModelPool.test.js
tests/turnTraceArchive.test.js
tests/turnTraceReport.test.js
```

</details>

<details>
<summary>TypeScript · 142 个文件</summary>

```text
tests/typescript/agentKernel.test.ts
tests/typescript/agentReminderReplay.test.ts
tests/typescript/butlerMemoryAndBriefing.test.ts
tests/typescript/chatRequestRecovery.test.ts
tests/typescript/commitmentDomain.test.ts
tests/typescript/deliveryGateway.test.ts
tests/typescript/deliveryReceipt.test.ts
tests/typescript/deviceClientReconnectAndOta.test.ts
tests/typescript/deviceGatewayAndWinAuth.test.ts
tests/typescript/deviceOtaAndCrossTask.test.ts
tests/typescript/devicePersistenceAndDualRole.test.ts
tests/typescript/episodicMemoryRoots.test.ts
tests/typescript/extensionsAndShadowWriter.test.ts
tests/typescript/groupModeration.test.ts
tests/typescript/jarvisConsoleService.test.ts
tests/typescript/jarvisEventBus.test.ts
tests/typescript/jarvisOwnerBridge.test.ts
tests/typescript/jarvisPhase2E2E.test.ts
tests/typescript/jarvisPhase3E2E.test.ts
tests/typescript/jarvisPhase4E2E.test.ts
tests/typescript/jarvisPhase5E2E.test.ts
tests/typescript/jarvisPhase5ToolsAndSettings.test.ts
tests/typescript/jarvisPhase6BE2E.test.ts
tests/typescript/jarvisPhase7E2E.test.ts
tests/typescript/jarvisPhase8E2E.test.ts
tests/typescript/jarvisPhase8Settings.test.ts
tests/typescript/kernelPersonaBinding.test.ts
tests/typescript/legacyPersonaRetirement.test.ts
tests/typescript/mainTurnSocialMemory.test.ts
tests/typescript/mcpBridgeAndMultimodal.test.ts
tests/typescript/memberMemoryBoundary.test.ts
tests/typescript/memoryApplicationBoundary.test.ts
tests/typescript/memoryCommands.test.ts
tests/typescript/mobileCompanion.test.ts
tests/typescript/moodTagParser.test.ts
tests/typescript/ownerCommitments.test.ts
tests/typescript/p2ChannelAdapter.test.ts
tests/typescript/p2ContainerSetup.test.ts
tests/typescript/p2DeliveryIntegration.test.ts
tests/typescript/p2LiveCli.test.ts
tests/typescript/p2LiveRedaction.test.ts
tests/typescript/p2MemoryManagement.test.ts
tests/typescript/p2Notifications.test.ts
tests/typescript/p2Workspace.test.ts
tests/typescript/p35Butler.test.ts
tests/typescript/p35Nodes.test.ts
tests/typescript/p35Plugins.test.ts
tests/typescript/p35Tools.test.ts
tests/typescript/p35Transfers.test.ts
tests/typescript/p35Workflow.test.ts
tests/typescript/p35Workspace.test.ts
tests/typescript/p3Accounts.test.ts
tests/typescript/p3Cache.test.ts
tests/typescript/p3ChannelGateway.test.ts
tests/typescript/p3ChannelRegistry.test.ts
tests/typescript/p3CliRegistry.test.ts
tests/typescript/p3Conversation.test.ts
tests/typescript/p3Execution.test.ts
tests/typescript/p3ExecutionWs.test.ts
tests/typescript/p3HostBridge.test.ts
tests/typescript/p3Memory.test.ts
tests/typescript/p3OwnerData.test.ts
tests/typescript/p3PlatformModels.test.ts
tests/typescript/p3Preferences.test.ts
tests/typescript/p3Sql.test.ts
tests/typescript/p3Triggers.test.ts
tests/typescript/p3WorkflowDevices.test.ts
tests/typescript/p3WorkflowEngine.test.ts
tests/typescript/personMemoryPolicy.test.ts
tests/typescript/personaExtensions.test.ts
tests/typescript/personaMoodRhythmAndPricing.test.ts
tests/typescript/personaSnapshot.test.ts
tests/typescript/personaSnapshotOutputs.test.ts
tests/typescript/personaTonePolicy.test.ts
tests/typescript/personaVoiceRenderer.test.ts
tests/typescript/phase10CompanionUiAndBridge.test.ts
tests/typescript/phase10HubMoodAndStream.test.ts
tests/typescript/phase10NativeShellCheck.test.ts
tests/typescript/phase10PcToolsV2.test.ts
tests/typescript/phase3RuntimeWiring.test.ts
tests/typescript/phase9AutonomyAndReflection.test.ts
tests/typescript/phase9GroupGovernance.test.ts
tests/typescript/phase9bCompanionProtocol.test.ts
tests/typescript/phase9bCompanionServer.test.ts
tests/typescript/phase9bInstallerAndDeploy.test.ts
tests/typescript/phaseBSoulIntegration.test.ts
tests/typescript/phaseCVoiceIntegration.test.ts
tests/typescript/phaseDToolsAndConsolidator.test.ts
tests/typescript/phaseEFlowGuardAndDropUi.test.ts
tests/typescript/promptLayerCache.test.ts
tests/typescript/qqAgentKernelRouter.test.ts
tests/typescript/qqCodeFenceText.test.ts
tests/typescript/qqExtensionBridgeAndSettings.test.ts
tests/typescript/qqGroupFloor.test.ts
tests/typescript/qqImageAttachmentSafety.test.ts
tests/typescript/qqMessageCoalescer.test.ts
tests/typescript/qqPhaseAIntegration.test.ts
tests/typescript/qqReplyFormatter.test.ts
tests/typescript/r0CommitmentSafety.test.ts
tests/typescript/r0DeviceLease.test.ts
tests/typescript/r2Artifact.test.ts
tests/typescript/r2DeviceAuthority.test.ts
tests/typescript/r2EventDelivery.test.ts
tests/typescript/r2Execution.test.ts
tests/typescript/r2PluginStorage.test.ts
tests/typescript/r3Pack.test.ts
tests/typescript/r3PluginHost.test.ts
tests/typescript/r3Runtime.test.ts
tests/typescript/r7aHub.test.ts
tests/typescript/r9Evaluation.test.ts
tests/typescript/r9ExecutionErasure.test.ts
tests/typescript/r9Repair.test.ts
tests/typescript/r9RepairPolicy.test.ts
tests/typescript/r9Scheduling.test.ts
tests/typescript/remoteOpsAndTaskLease.test.ts
tests/typescript/remoteOpsPolicy.test.ts
tests/typescript/speakerCardAndHighlight.test.ts
tests/typescript/sqliteLivingMemory.test.ts
tests/typescript/sqliteLongTermMemory.test.ts
tests/typescript/sqliteMemoryBoundary.test.ts
tests/typescript/sqliteUnifiedStorageE2E.test.ts
tests/typescript/sqliteWorkingAndCommitments.test.ts
tests/typescript/toolPolicy.test.ts
tests/typescript/unifiedStorageAdapters.test.ts
tests/typescript/unifiedStorageDomain.test.ts
tests/typescript/v2ToolAndTurnAlerting.test.ts
tests/typescript/voiceSession.test.ts
tests/typescript/waveR1ConsoleSecurity.test.ts
tests/typescript/waveR1IngressAndRecall.test.ts
tests/typescript/waveR2LivingMemoryAndCron.test.ts
tests/typescript/waveR2PersonaAndRuntime.test.ts
tests/typescript/waveR2StreamingAndPerf.test.ts
tests/typescript/waveR3DeviceGatewayAndNode.test.ts
tests/typescript/waveR3OtaAndDeploy.test.ts
tests/typescript/waveR4LegacyShutdownAndExtensions.test.ts
tests/typescript/wp2KernelHardening.test.ts
tests/typescript/wp3ToolsAndDiscovery.test.ts
tests/typescript/wp4ParticipationAndClassifier.test.ts
tests/typescript/wp5ButlerIntelligence.test.ts
tests/typescript/wp6TurnTraceAndEval.test.ts
tests/typescript/wsDeviceServer.test.ts
tests/typescript/wsDeviceV2Server.test.ts
```

</details>
