# 三期验收台账

验收依据为三期 PRD v2.0 的 P3-D1 至 P3-D4 和 P3-E1 至 P3-E32。下表记录每项核对的代码、执行命令和需要独立见证的结果。路径存在和源码中出现关键符号只证明证据可定位。测试结论以冻结候选上的原始命令输出为准。真实旧快照及线上环境记录见 [迁移矩阵](MIGRATION-MATRIX.md)。

| 产品要求 | 工程约束与证据 | 复验 |
| --- | --- | --- |
| **P3-D1** 三库、缓存、号池与计量 | E1–E16，`packages/core/storage-sql/sql/infrastructure/migrations.ts`、`apps/server/bootstrap/platformModels.ts`、`packages/console/src/domains/models/PlatformAccountPool.vue` | C1、C4、C5、C6、C10 |
| **P3-D2** 三工具、任务书、画布和调度 | E17–E27，`apps/server/bootstrap/platformDispatch.ts`、`apps/server/bootstrap/platformTriggers.ts`、`packages/console/src/domains/tasks/workflow/WorkflowEditor.vue` | C2、C3、C6、C8 |
| **P3-D3** 单主人与协作者权限骨架 | E28，`packages/core/contracts/authorization.ts`、`apps/server/bootstrap/platformServices.ts` | C1、C2、C5、C7 |
| **P3-D4** 双向节点与隔离迁移 | E29–E32，`scripts/qq-gateway.mjs`、`plugins/channel-qq/adapter/gatewayAdapter.ts`、`scripts/migrate-legacy-to-standard.mjs` | C2、C3、C5、C7、C11 |

## 可复验命令

| 编号 | 命令 | 证据范围 |
| --- | --- | --- |
| C1 | `node scripts/backend-test.mjs --file tests/typescript/p3Sql.test.ts --file tests/typescript/p3Execution.test.ts --file tests/typescript/p3Memory.test.ts --file tests/typescript/p3Cache.test.ts --file tests/typescript/p3Accounts.test.ts --file tests/typescript/p3PlatformModels.test.ts` | 方言、事务、记忆、缓存、号池和宿主模型 |
| C2 | `node scripts/backend-test.mjs --file tests/typescript/p3CliRegistry.test.ts --file tests/typescript/p3HostBridge.test.ts --file tests/typescript/p3ExecutionWs.test.ts --file tests/typescript/p3WorkflowEngine.test.ts --file tests/typescript/p3ChannelRegistry.test.ts --file tests/typescript/p3ChannelGateway.test.ts --file tests/typescript/p3WorkflowDevices.test.ts --file tests/p3NativeHeadless.test.js --file tests/p3Hub.test.js` | CLI、设备、工作流与渠道 |
| C3 | `node --test tests/p3WorkflowCommand.test.js tests/p3Migration.test.js tests/p3Recovery.test.js tests/p3Rehearsal.test.js` 和 `node scripts/phase3-migration-replay.mjs` | 本地 CLI、MCP 与合成迁移夹具。迁移夹具使用构建产物 |
| C4 | `node scripts/migrate-platform.mjs --plan --file <scratch-db>`，再以 `--apply` 和 `--verify` 分别执行 | 独立 SQLite 路径的显式迁移 |
| C5 | `node scripts/phase3-services.mjs --sqlite`；在独立回环测试库分别设置 PostgreSQL 16 和 MySQL 8.4 的 `DATABASE_URL` 并执行 `node scripts/phase3-services.mjs --sql`；设置 Redis 7 的回环 `REDIS_URL` 并执行 `node scripts/phase3-services.mjs --redis` | 真实服务契约。保存各目标版本与各自输出 |
| C6 | `node tests/phase3WorkflowBrowser.mjs` | 实际 standard 宿主和 Chrome 的鼠标、画布精度、实况观战及中英文主题截图。可用 `SHILOH_BROWSER_BACKEND` 和 `SHILOH_BROWSER_FRONTEND` 指定候选构建 |
| C7 | `node scripts/check-boundaries.mjs`、`node scripts/standard-runtime-dependency-check.mjs`、`node scripts/check-jargon.mjs`、`npm run protocol:check` | 分层、无 QQ 目录依赖、公开文字、协议生成 |
| C8 | `node scripts/probe-host-cli.mjs <codex|agy|dsh> <absolute-binary>` | 本机 CLI 二进制与能力准入。分别记录三个工具的结果 |
| C9 | `node scripts/verify-phase3-evidence.mjs --require-browser` | 台账、源码锚点和浏览器证据完整性 |
| C10 | 依次执行 `node scripts/recover-platform.mjs backup --offline --snapshot <snapshot> --file <source-db>`、`node scripts/recover-platform.mjs verify --snapshot <snapshot>`、`node scripts/recover-platform.mjs restore --offline --snapshot <snapshot> --file <restored-db>` | 始终使用获授权的临时库。远程库用独立 `DATABASE_URL` 代替 `--file` |
| C11 | [迁移矩阵](MIGRATION-MATRIX.md) 中的离线 dry run、隔离 apply、verify 及 R1–R13 | 真库真迁，由独立复核人在授权隔离环境记录 |

## P3-E1–E32

| 约束 | 实现定位 | 可执行核对 | 待保留结果或需确认的边界 |
| --- | --- | --- | --- |
| **P3-E1** 单一主库 | `packages/core/storage-sql/sql/infrastructure/database.ts`、`apps/server/bootstrap/platformHub.ts` | C1、C5 | 两种远程库断连与冲突变量时启动阻断证据 |
| **P3-E2** 异步仓储与驱动隔离 | `packages/core/contracts/persistence.ts`、`packages/core/storage-sql/sql/infrastructure/database.ts` | C1、C7 | 核查宿主业务入口实际使用 SQL 契约 |
| **P3-E3** 固定物理事务与同步误用阻断 | `packages/core/storage-sql/sql/infrastructure/database.ts`、`packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.ts` | C1、C2 | 网络、Redis、CLI 和 WS 操作位于提交边界外 |
| **P3-E4** 原子审批、预算、三域锁、租约和派发意图 | `packages/core/storage-sql/execution/infrastructure/execution.ts`、`apps/server/bootstrap/platformDevices.ts` | C1、C2、C5 | 核查真实宿主事务使用及中途故障回滚 |
| **P3-E5** SQLite WAL、串行事务与延迟观测 | `packages/core/storage-sql/sql/infrastructure/database.ts` | C1、C5 | 收录压力测试时的事件循环延迟与数据库排队情况 |
| **P3-E6** 版本、迁移独占与校验和 | `packages/core/storage-sql/sql/infrastructure/schema.ts`、`scripts/migrate-platform.mjs` | C4、C5 | 独立见证 MySQL 非事务 DDL 中断重入及历史 SQLite 迁移保持 |
| **P3-E7** 跨库类型、字符集与大小写 | `packages/core/storage-sql/sql/infrastructure/schema.ts`、`tests/helpers/p3ServiceSql.mjs` | C1、C5 | PostgreSQL、MySQL、SQLite 分别记录中文、Emoji、数值与回滚 |
| **P3-E8** 中文检索与主体遗忘 | `packages/core/storage-sql/memory/infrastructure/longTerm.ts`、`tests/typescript/p3Memory.test.ts`、`apps/server/bootstrap/platformConversation.ts` | C1、C5 | 三库排序、授权隔离与删除一致性。主人向量查询需显式启用并允许非群聊 |
| **P3-E9** 远程主库与业务文件库存 | `apps/server/bootstrap/platformHub.ts`、`apps/server/bootstrap/platformOwnerData.ts`、`apps/server/bootstrap/platformPreferences.ts`、`scripts/lib/legacy-memory.mjs` | C1、C11 | 核查远程配置运行期间的数据目录及非业务引导文件的例外 |
| **P3-E10** 新表备份、恢复、冻结和删除 | `scripts/core-recovery.mjs`、`scripts/recover-platform.mjs` | C5、C10 | 两种远程主库各自保存恢复和删除的实机凭证 |
| **P3-E11** 主库宿主栅栏，Redis 增强 | `packages/core/storage-sql/execution/infrastructure/platformHost.ts`、`apps/server/bootstrap/platformServices.ts` | C1、C5 | Redis 断连时验证主库独占与执行安全仍成立 |
| **P3-E12** Redis 熔断、内存退化与持久报警 | `packages/core/control-plane/cache/infrastructure/hybridCache.ts`、`tests/helpers/p3ServiceRedis.mjs` | C1、C5 | 真实 Redis 7 断开、恢复、超时上界、出站报警 |
| **P3-E13** 多 Key 池与单 Key 自动禁用 | `packages/core/storage-sql/accounts/infrastructure/accountPool.ts`、`tests/typescript/p3Accounts.test.ts` | C1 | 真实供应商侧故障需要受控凭据或可复现替身 |
| **P3-E14** 首次有效输出、切换和同轮预算 | `packages/core/storage-sql/accounts/infrastructure/accountControlPlane.ts`、`apps/server/bootstrap/platformModels.ts` | C1 | 用真实宿主执行一次产出中断和一次有副作用工具流 |
| **P3-E15** 并发预留、已派发、结算、退还与 UNKNOWN | `packages/core/storage-sql/accounts/infrastructure/accounts.ts`、`tests/typescript/p3Accounts.test.ts` | C1、C5 | 维护未知用量的人工对账证据 |
| **P3-E16** 小时聚合、重建和日志库事务 Outbox | `packages/core/storage-sql/accounts/infrastructure/accounts.ts`、`apps/server/bootstrap/platformServices.ts` | C1、C5 | 运行独立日志库的故障重放及停机刷盘 |
| **P3-E17** CLI 注册表和真实二进制授权 | `packages/core/control-plane/jobs/hostCliAdapterRegistry.ts`、`scripts/probe-host-cli.mjs` | C2、C8 | Codex、Antigravity、DeepSeek 三套版本和能力分开记录 |
| **P3-E18** 只读、受控工作树与写前计划 | `apps/server/bootstrap/platformCli.ts`、`packages/core/control-plane/workflows/infrastructure/workflowEngine.ts` | C2、C8 | 核查实际派生进程权限、分支隔离和原厂助手开关 |
| **P3-E19** 三域写锁及 Windows 占用保护 | `packages/core/storage-sql/execution/infrastructure/execution.ts`、`apps/server/bootstrap/controlledGit.ts` | C1、C2 | 在 Windows 实际持有目录/文件句柄，收录保留工作树证据 |
| **P3-E20** Antigravity 单设备槽位及漂移阻断 | `packages/core/control-plane/jobs/hostCliAdapterRegistry.ts`、`tests/typescript/p3CliRegistry.test.ts` | C2、C8 | 真机已有 Antigravity 客户端时等待或复用任务书 |
| **P3-E21** 观战隐私及 OAuth 边界 | `apps/server/bootstrap/platformCli.ts`、`packages/core/control-plane/jobs/cliLiveWindow.ts`、`packages/console/src/domains/tasks/workflow/WorkflowWatch.vue` | C2、C6、C8 | 实际端侧流跨分片脱敏及浏览器、日志和诊断包无持久化 |
| **P3-E22** 协议同源和确认顺序 | `protocol/v2/schema.json`、`packages/core/control-plane/devices/infrastructure/wsDeviceV2Server.ts`、`tests/typescript/p3WorkflowDevices.test.ts` | C2、C7 | TS/Rust 同源、旧设备连通、写入前确认被拦截 |
| **P3-E23** 不可变图版本、哈希和授权代次 | `packages/core/contracts/workflows.ts`、`packages/core/control-plane/workflows/infrastructure/workflowEngine.ts` | C2、C6 | 保存、改图和撤销后实测旧授权不可复用 |
| **P3-E24** 有界循环及三值条件 | `packages/core/control-plane/workflows/infrastructure/workflowGraph.ts`、`tests/typescript/p3WorkflowEngine.test.ts` | C2、C6 | CLI 自循环、IF 缺少证据、总步数/预算/截止时间 |
| **P3-E25** 任务书逐字节传递和三层黑板 | `packages/core/control-plane/workflows/infrastructure/workflowEngine.ts`、`scripts/shiloh-workflow.mjs` | C2、C3 | 核对实际宿主 CLI 接收文本及配置权限分离 |
| **P3-E26** 局部保留、未知冻结与单轮追加 | `packages/core/control-plane/workflows/infrastructure/workflowEngine.ts`、`tests/typescript/p3WorkflowEngine.test.ts` | C2、C6 | 收录并行超时后单支恢复及产物保留 |
| **P3-E27** JSON/YAML、本地 CLI 与 MCP 鉴权 | `packages/core/control-plane/workflows/infrastructure/workflowGraph.ts`、`tests/p3WorkflowCommand.test.js` | C2、C3、C6 | 入站幂等、工作区内任务书、禁止任意命令参数 |
| **P3-E28** 主体、业务作用域与统一鉴权 | `packages/core/contracts/authorization.ts`、`packages/core/storage-sql/sql/infrastructure/identity.ts`、`apps/server/bootstrap/platformPersonas.ts`、`apps/server/bootstrap/platformEnrollment.ts`、`packages/core/storage-sql/execution/infrastructure/deviceEnrollment.ts` | C1、C2、C5、C7 | 逐入口校验主人批准及授权失效复查 |
| **P3-E29** 无 QQ 依赖与渠道注册 | `apps/server/bootstrap/standaloneStandardHost.ts`、`scripts/standard-runtime-dependency-check.mjs`、`apps/server/bootstrap/platformChannels.ts` | C2、C7 | 独立生成无 QQ 插件目录的构建和核心测试凭证 |
| **P3-E30** 主人好友引用审批与 Web 后备 | `apps/server/bootstrap/platformChannels.ts`、`tests/typescript/p3ChannelRegistry.test.ts`、`tests/typescript/p3ChannelGateway.test.ts` | C2、C11 | OneBot/NapCat 真通道，不受支持动作和伪造引用负例 |
| **P3-E31** 旧快照离线迁移、加密重封装与对账 | `scripts/migrate-legacy-to-standard.mjs`、`tests/p3Migration.test.js`、`tests/helpers/p3MigrationFixture.mjs`、`scripts/phase3-migration-replay.mjs` | C3、C10、C11 | R1–R13 真迁待独立见证 |
| **P3-E32** 洁净室、真库 CI、Chrome 与发布准入 | `.github/workflows/verify.yml`、`tests/phase3WorkflowBrowser.mjs`、`scripts/verify-phase3-evidence.mjs` | C5–C11 | 完整 CI 运行链接、隔离真迁验收和主人正式切换批准 |

## 执行记录

冻结候选、构建版本、执行日期和实际命令输出由执行方登记。

| 轨道 | 实测凭证 | 当前登记 |
| --- | --- | --- |
| A 本地回归 | 本地基线 `6a2f9499` 上的工作区，Windows 11、Node 24.14.0。命令及数量见下文 | 未签收 |
| B 外置 CI | PostgreSQL 16、MySQL 8.4、Redis 7 独立任务与完整输出 | 待实跑 |
| B 隔离真迁 | R1–R13、实际旧快照指纹、目标版本、脱敏对账、跨团队复核 | 待独立执行 |
| 正式切换 | 主人批准与执行窗口 | 待批准 |

## Track A 实测记录（2026-12-29，Windows 11 离线）

基线为 `main` 上的 `6a2f9499729e929990f4a786ae71ee8e278d7bbf`。本地使用 Node 24.14.0、TypeScript 5.9.3、Puppeteer 24.43.1（锁文件与已安装包一致）、Chrome 159.0.8154.113 和 `C:\Program Files\Google\Chrome\Application\chrome.exe`。环境设置为 `npm_config_offline=true`、`SHILOH_TEST_ISOLATED_WINDOWS=1`、`PUPPETEER_EXECUTABLE_PATH` 和 `SHILOH_AGENT_TEST_CHROMIUM` 指向上述浏览器。后端阶段回归用 `BACKEND_TEST_CONCURRENCY=2`，平台安全、二期专项也用 2，三期专项用 3。以下几个专项与后端阶段回归有交集，计数不可累加。

| 门禁 | 实际命令与结果 | 本地原始记录 |
| --- | --- | --- |
| 构建和边界 | `npm run backend:typecheck`、`npm run backend:build` 均退出 0，构建 3,639 个文件。`npm run test:boundaries` 9/9，含桌面目录联接守卫和协议检查 | `reports/p3-typecheck31.log`、`reports/p3-build31.log`、`reports/p3-boundaries31.log` |
| 后端阶段回归 | `npm run backend:test -- --phase` 退出 0。发现 898 个文件，执行 685 个可移植文件及 4 个 Chromium 文件，209 个环境依赖文件未运行。前一组 6,350/6,371 通过、21 跳过，后一组 63/63 通过，均 0 失败 | `reports/p3-backend-final31.log` |
| 控制台 | `npm run console:check`、`npm run console:build` 均退出 0。`npm run console:test` 52 个文件，572/572 通过 | `reports/p3-console-check22.log`、`reports/p3-console-build22.log`、`reports/p3-console-test22.log` |
| 公开文案 | `npm run i18n:check` 校验 11 本字典、508 个键。`npm run jargon:check` 通过 | `reports/p3-i18n22.log`、`reports/p3-jargon22.log` |
| 真实 Chrome | `npm run test:phase3-browser` 退出 0。31 次按下、293 次移动。拖拽 43 帧，中位间隔 7 ms，最大 7.2 ms，中位帧率 142.86 fps。端点误差 0.000031 px，光标锚点误差 0.000039 px，条件节点面积比 27.43% | `reports/p3-browser31.log` 与[交互实测](screenshots/phase3/workflow-interactions.json) |
| SQLite 迁移与恢复 | C4 与 C10 实跑。新库计划、应用并验证 v27–30，47 张表空库备份、校验、恢复，再次验证无待迁移版本。非空数据另见合成回放 | `reports/p3-sqlite-recovery.json` |
| 排队与心跳 | `node tests/phase3SqlitePressure.mjs` 16 个并发请求、64 批、1,024 次写入，逐笔核对排他顺序。队尾等待归零，单次采样中事件循环 P99 为 25.13 ms，含排队的端到端 P99 为 72.95 ms。Windows 实际持有文件句柄时空闲状态未确认，清理资格被拒 | `reports/p3-pressure31.log`。相同工作目录内的独立前后对照另见 `reports/p3-operational30.json`、`reports/p3-operational31.json`，前后两次事件循环 P99 分别为 106.89 和 25.00 ms。采样分辨率 20 ms |
| 宿主工具 | C8 使用本机原生 `codex.exe` 取得 `codex-cli 0.180.0-alpha.5.1` 的版本和帮助契约，SHA-256 为 `354298e06c4272b6e5413bfd0554bc8f35e7862bc0dabe432909948964751beb`。未执行真实模型任务 | `reports/p3-probe-codex6.log` |
| 演练包 | 解析 2 份 YAML，检查 2 个 Bash 入口、3 段容器入口和 3 段 CI 多行命令的 shell 语法，检查 8 个 Node 脚本语法。未启动真实容器 | `reports/p3-syntax32.json` |
| 平台安全、二期、离线评测 | `npm run test:platform-security` 239/242 通过，3 跳过。`npm run test:phase2` 28/29 通过，1 跳过。`npm run eval:v2` 8/8、另 7 项强制检查通过，`veto=false` | `reports/p3-platform-security31.log`、`reports/p3-phase231.log`、`reports/p3-eval31.log` |
| 三期后端 | `npm run test:phase3` 23 个测试文件，85/85 通过，0 跳过。另执行纯净宿主检查和 8 个 SQLite 契约检查。真实 Redis 客户端连接本地 RESP 协议桩，8/8 通过 | `reports/p3-p3-final31.log` |
| 独立宿主 | `npm run standard-runtime-dependency-check` 生产入口可达 75 个模块，0 个来自 QQ 插件。仅复制闭包到独立目录运行，验证登录、设备配对与撤权、角色编辑、MCP 和本地命令幂等、中文及 CRLF 原样传递。再运行 15 个三期 TypeScript 核心测试文件，55/55 通过 | `reports/p3-pure31.log`。测试额外带入协议样例和旧同步事务守卫。两组显式实例化 QQ 适配器的测试只在完整套件运行 |
| 迁移与运维专项 | `node --test tests/p3Migration.test.js tests/p3WorkflowCommand.test.js tests/p3Recovery.test.js tests/p3Rehearsal.test.js` 15/15，含冻结、重复导入与损坏索引拒绝 | `reports/p3-migrations31.log` |
| 合成快照 | `node scripts/phase3-migration-replay.mjs` 真实调用迁移器 6 次，SQLite 目标两种密钥策略均完成预检、写入与复验。每次 `unresolvedCount=0`。两次恢复各 47 张表、58,158 行 | `reports/p3-replay31.log` |
| 迁移与协议 | `npm run migration:report` 退出 0，`sourceBoundaryViolations=0`。`npm run protocol:check` 退出 0，核对生成内容，未编译 Rust | `reports/p3-migration-report31.log`、`reports/p3-protocol31.log` |
| 打包和启动 | `node scripts/pack-agent.mjs` 退出 0。在产物中核对 14 个文件摘要、6 项生产依赖声明，初始化并启动标准宿主，未登录读取工作流返回 401。使用工作区已有依赖 | `reports/p3-pack31.log`、`reports/p3-packed-runtime31.json` |
| 独立目录启动 | `npm ci --offline --omit=dev --ignore-scripts` 在空目录因本机缓存缺失失败（`ENOTCACHED`）。另将锁文件版本匹配的 537 个生产依赖目录复制到仓库外新临时目录，20 个可选依赖缺席。设置 `SHILOH_AGENT_RELEASE_DIR` 后运行 `node tests/phase3AgentPackage.mjs`，验证 23 个直接依赖都从该目录解析，14 个文件摘要正确、宿主可启动且未登录请求返回 401。私有引导配置放在工作区隔离临时目录 | `reports/p3-offline-pack31.json`、`reports/p3-isolated-pack32.json`。全新安装仍须 CI 验证 |
| 证据和发布 | `npm run phase3:evidence` 和下方带原始日志的复核通过。强制完整后端、强制 Track B 两个负例分别被拒绝。`npm run release:verify` 通过本地未提交工作区夹具校验，`releaseAccepted=false` | `reports/p3-evidence-final32.log`、`reports/p3-evidence-logs32.log`、`reports/p3-strict32.json`、`reports/p3-release-final32.log` |

### 复核方式

```sh
node scripts/verify-phase3-evidence.mjs --require-browser --backend-log reports/p3-backend-final31.log --suite-log reports/p3-p3-final31.log --replay-log reports/p3-replay31.log --pressure-log reports/p3-pressure31.log
```

验证器同时核对 TAP 汇总、当前测试文件清单、无 QQ 运行目录、原始日志 SHA-256、浏览器测量与合成迁入数量。附加 `--require-complete-backend` 时遇到漏测或跳过必须失败。附加 `--require-track-b` 时拒绝以本地材料替代独立签收。日志路径留在本机 `reports/`，不会随源代码检入。

- 工作流图的实测凭证包括[中文编排](screenshots/phase3/workflow-edit-light.zh-CN.png)、[自循环](screenshots/phase3/workflow-self-loop.zh-CN.png)、[中文实况](screenshots/phase3/workflow-live-light.zh-CN.png)、[英文暗色](screenshots/phase3/workflow-edit-dark.en-US.png)。顶层手柄层级为 20，四边滑移、重挂、35 px 内吸附与 38 px 外拒绝、8 px 网格、撤销不恢复授权、模板另存不继承授权均已实测。两枚深色分支标签不透明。用合成观战标记检查浏览器存储及停机前 7 个、停机后 5 个宿主文件，均无命中。采样结果只描述本机此次运行。
- 两种合成迁移分别覆盖 `shiloh-production` 重封装、`qq-production` 保留原密钥。每路检查 12 个密封槽、4 份人设、2,648 条长期记忆、28 个会话、23,504 条消息、153 条线索、28 条承诺（冻结其中 10 条）、3 台设备归档、1 条内省、4 篇日记，排除 10,394 条旧 QQ 去重记录。写入和复验均核对 31,758 个倒排项。上述数量来自合成数据。
- 后端未运行文件涉及 POSIX、Linux、macOS、Redis、符号链接权限和压缩工具，按文件去重后为 209 个。另有 21 项跳过，其中 17 项需要具备进程总内存硬限制的隔离运行环境，2 项需要符号链接权限，另需 `redis-check-rdb` 和 Linux 设备守护进程。旧设备授权测试在并发运行中曾间歇失败，串行回归、双并发回归和后续平台专项均通过。仍需独立复查并发稳定性。

## 未签收项与交接

1. 当前会话不可写入 `.git/index.lock`，没有三期新增提交。仅在 `main` 的现有工作目录中开发。工作区保留改动，未执行推送、线上连接或切换。开发目录指令以作者最新批复为准。候选需要在 Git 可写环境形成可复核提交并重新验证。
2. 纯净宿主与旧宿主的操作差异见[迁移矩阵](MIGRATION-MATRIX.md)。已接入的 SQL 路径、标准宿主启动与检索对账均不能单独证明全部旧业务等价。完整管家自动化、部分插件、设备管理和附件能力仍有缺口。图片、搜索等槽位已登记并迁移，尚缺全量运行消费者。原有旧库必须经离线迁入，禁止让新主库静默替代旧数据。
3. 本地缺少 Rust 工具链、Docker 及真实服务。Codex 已做本机原生版本探测，`agy` 只有包装入口，`dsh` 未安装。三工具真实任务、桌面端、远程设备、服务容器、真实旧快照、OneBot/NapCat 引用审批与 R1–R13 尚无独立签收。未经核实的能力不得标为 `READY`。
4. 具体命令、前置条件与身份边界见[复验手册](PHASE3-OPERATIONS.md)和[隔离演练包](../../deploy/rehearsal-phase3/README.zh-CN.md)。外部测试执行人独立留存证据与缺陷复测结果。工作区夹具不可发布。正式切换需主人另行批准。
