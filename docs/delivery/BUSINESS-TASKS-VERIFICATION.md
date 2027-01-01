# 业务任务 v35 本地验收记录

工作树基于 `057f017a`，平台为 Windows，Node.js 24.14.0，TypeScript 5.9.3。接口、权限和错误码见[业务任务指引](BUSINESS-TASKS.md)。完整变更目录见文末。

## 核验范围

- 标准宿主注册了 90 个服务操作，其中业务任务 6 个、角色 2 个和外部接入管理 2 个。外部任务接口前置分流。独立控制台没有业务能力时沿用已有界面。没有新增后台消费者或推送器。
- `tests/typescript/businessTask*.test.ts` 的 32 项测试覆盖 27 个旧摘要、三方言 v35 DDL、SQLite 触发器和复合外键、两套状态矩阵、授权与会话撤销、用户删除竞争、跨提交人隔离、图版本与审批等待。HTTP 测试使用本地标准宿主，仓储测试使用真实 SQLite。单库提交重放并发度为 40，HTTP 同体及异体两轮各 16 个并发请求。
- 提交人和幂等键共同决定唯一性。对只有提交权的身份，原提交来源只能收到任务编号和当前状态。审批决策和普通流转分开授权，读取范围同时约束编辑与审批。基准图按个人分区读取，任务在根目录分区统一授权。本轮新增的外部任务流转和审批也要求分别显式授予对应权限。
- 提交、实例修订、排队运行、事件和审计在同一事务落地。服务端指针锁住已触达部分，测试验证修改出口后下一步读取新修订，以及失败重试不会覆盖历史。测试数据用事务回滚清理，触发器始终生效。

## 命令和结果

Windows 使用 `npm.cmd`。分批调用 `node scripts/phase35-gates.mjs <门禁名...>` 执行下列同名 npm 脚本，原始日志和摘要在本机 `reports/phase35-*.log` 和对应的 `.json` 文件中。真实浏览器使用本地 Chrome 和临时合成数据。

| 实际命令 | 核验结果 |
| --- | --- |
| `npm run backend:test -- --phase` | Windows 可用清单 710 个文件，合计 6,472 项通过、0 失败、21 跳过。其中 706 个可移植文件通过 6,409 项，另外 4 个集成文件通过 63 项 |
| `npm run backend:typecheck`、`npm run backend:build` | 业务代码与测试类型检查通过，构建产出 3,669 个文件 |
| `npm run test:boundaries`、`npm run protocol:check` | 9 项边界测试与协议校验通过 |
| `npm run i18n:check`、`npm run jargon:check` | 16 套词典共 1,011 个双语键，公开文案检查通过 |
| `npm run console:check`、`npm run console:test`、`npm run console:build` | 类型检查、62 个文件 620 项测试及生产构建通过 |
| `npm run standard-runtime-dependency-check` | 独立加载 147 个模块，QQ 模块为 0，28 个文件 100 项测试通过 |
| `npm run test:phase3` | 23 个文件 87 项全过，另含 100 项隔离宿主、9 项 SQLite 服务契约、8 项离线 RESP 夹具测试 |
| `npm run test:platform-security` | 46 个文件，239 通过、0 失败、3 跳过。跳过项需要真实 Redis RDB 校验工具、符号链接权限和 Linux 守护进程 |
| `npm run eval:v2` | 8 个离线场景与 7 个必过项全部通过，三次评测均通过 |
| `npm run test:phase35` | 含新增业务任务专项，共 20 个文件 79 项通过，无跳过 |
| `npm run phase35:workspace` | 两个文件共 14 项全过 |
| `npm run phase35:desktop`、`node --test tests/r5Desktop.test.js` | 桌面前端 61 项与静态契约 7 项通过，桌面前端构建及单一 Vue 运行时检查通过 |
| `npm run phase35:migration-replay` | 真实 SQLite v30 至 v35 逐版升级，v34 为 65 张表，v35 为 74 张表，两份归档恢复。另做 PostgreSQL 与 MySQL 离线计划检查 |
| `node scripts/phase3-migration-replay.mjs` | 两种密钥处理方式各完成预演、写入、核验和 58,001 行恢复，各含 23,504 条消息、2,648 条记忆、31,758 条倒排记录 |
| `npm run phase3:services:sqlite`、`node scripts/phase3-services.mjs --sqlite` | 9 项服务契约通过，涵盖提交重放、直接 SQL 拒写、并发锁、恢复与备份 |
| `node tests/phase3SqlitePressure.mjs` | 16 路、64 批共 1,024 次写入，最终队列为空 |
| `node tests/businessTasksBrowser.mjs` | 提交、列表、详情、状态、活跃节点拒改、未触达节点修改、双版本历史、创建角色、密钥签发和只提交权限重放通过 |
| `node tests/phase35MultiUserBrowser.mjs` | 双浏览器上下文的邀请、私有数据和即时撤权通过，浏览器错误数为 0 |
| `npm run test:phase3-browser`、`npm run test:phase35-browser`、`npm run phase3:evidence` | 两套工作流实测和截图校验通过，并发审批分别返回 200 和 409 |
| `npm run phase35:evidence -- --legacy-replay` | 校验本次 20 项本地门禁的原始日志、状态及摘要，重新验证 6 张浏览器截图、旧库回放、两端构建清单，结果通过 |
| `npm run migration:report`、`git diff --check` | 源码边界违规数为 0，差异格式检查通过 |

专项集成首轮单独执行了以下命令，第一条 30 项全部通过，第二条单独复核双用户会话通过。后续补充的 5 项包括三方言 DDL、MySQL 诊断分支和待核验转审批竞争，已纳入 `test:phase35`。

```powershell
npm.cmd run backend:test -- --file tests/typescript/businessTaskSchema.test.ts --file tests/typescript/businessTaskAccess.test.ts --file tests/typescript/businessTaskWorkflow.test.ts --file tests/typescript/businessTaskStore.test.ts --file tests/typescript/businessTasksHttp.test.ts --file tests/p3Recovery.test.js
node node_modules/.build-business-http-check/tests/typescript/p35MultiUserIsolation.test.js
```

下列命令重新读取本次生成的日志。工作流浏览器截图使用临时目录，保留已有发布截图。日常复跑可直接使用表中 npm 命令。

```powershell
$env:SHILOH_BROWSER_EVIDENCE_DIR = 'reports/phase35-phase3-browser'
npm.cmd run phase3:evidence -- --suite-log reports/phase35-test-phase3.log --replay-log reports/phase35-legacy-replay.log --pressure-log .build-business-review/pressure.log --backend-log .build-business-review/backend-phase-final.log
$env:SHILOH_BROWSER_EVIDENCE_DIR = '.build-business-review/gate35-browser'
npm.cmd run phase35:evidence -- --legacy-replay
```

## 验证边界与复跑说明

- 后端共发现 919 个测试文件。Windows 运行器排除需要 POSIX、Linux、macOS、systemd、Redis、已安装发布包、文件符号链接权限或 Info-ZIP 的 209 个文件。已选清单内的 21 个跳过项涉及总内存隔离执行器、文件符号链接、Redis RDB 工具及 Linux 专属能力。专项计数与完整清单有重叠，不应累加。最终回归使用 `SHILOH_TEST_ISOLATED_WINDOWS=1` 和 `BACKEND_TEST_CONCURRENCY=2`，完整日志由证据脚本核对过文件总数、通过数、跳过数及 SHA-256。
- PostgreSQL、MySQL 和 Redis 本机均无可用服务。PostgreSQL 与 MySQL 已校验迁移计划、历史描述符摘要和三库 DDL 文本。MySQL 的插入诊断分支使用模拟警告和 SQLite 事务测试。本机没有执行 PostgreSQL 或 MySQL 的 DDL、实际目录检查、锁竞争及真实驱动警告验证。仓库的专用服务契约已接入业务任务写入。外部数据库验收仍须在对应实例上执行。
- 最初的并行回归中，双用户 HTTP 隔离用例收到 401。改用后端运行器的独立测试目录，保留原鉴权断言。最终完整并行回归通过。隔离宿主按仓库 Windows 选项串行测试。初次嵌套沙箱内 Chrome 启动超时，后续通过本机隔离的 Chrome 进程运行。
- 旧工作流浏览器脚本已对齐页面确认框及构建版本。桌面静态测试原先只识别单窗口和 13 个命令，现核对 40 个命令、各窗口权限上限、原生命令入参和托盘行为。原有 pet 窗口配置列有截屏权限，原生处理器只接受 main 和 commander，测试同时检查此限制和 pet 页面不调用截屏。没有修改桌面原生权限或运行代码。
- 本次验收不含在线业务数据、生产切换或桌面原生 Rust 发布构建。旧版生产验收数据不计入此次测试。

## 变更文件清单（60 个，修改 37 个，新增 23 个）

| 路径 | 文件 |
| --- | --- |
| `apps/server/bootstrap/` | `platformBusinessTasks.ts`、`platformHub.ts`、`platformUsers.ts`、`standaloneAgentConsole.ts`、`standaloneStandardHost.ts` |
| `docs/` | `SECURITY_BASELINE.md` |
| `docs/delivery/` | `BUSINESS-TASKS-VERIFICATION.md`、`BUSINESS-TASKS.md`、`MIGRATION-MATRIX.md` |
| `packages/console/src/components/` | `AppShell.vue`、`BusinessRoleManagement.vue`、`ExternalClientManagement.vue`、`MemberManagement.vue`、`memberManagement.css` |
| `packages/console/src/domains/tasks/` | `BusinessTaskSubmission.vue`、`BusinessTaskWorkflow.vue`、`BusinessTasksView.vue`、`businessTasksView.test.ts`、`index.vue` |
| `packages/console/src/domains/tasks/workflow/` | `WorkflowCanvas.vue` |
| `packages/console/src/lib/` | `consoleSession.ts`、`platformUsers.ts`、`platformUsersUi.test.ts`、`platformUsersUi.ts` |
| `packages/console/src/shared-ui/` | `i18n.ts` |
| `packages/console/src/shared-ui/messages/` | `businessTasks.ts`、`members.ts`、`public.ts` |
| `packages/core/contracts/` | `agentConsole.ts`、`businessTasks.ts`、`persistence.ts` |
| `packages/core/control-plane/workflows/infrastructure/` | `taskWorkflowHotEdit.ts` |
| `packages/core/storage-sql/sql/infrastructure/` | `database.ts`、`migrations.ts`、`schema.ts` |
| `packages/core/storage-sql/tasks/infrastructure/` | `businessTaskAccess.ts`、`businessTaskStore.ts` |
| `scripts/lib/` | `platform-recovery.mjs` |
| `scripts/` | `phase3-migration-replay.mjs`、`phase35-gates.mjs`、`phase35-migration-replay.mjs`、`phase35-tests.mjs`、`recover-platform.mjs`、`verify-phase3-evidence.mjs`、`verify-phase35-evidence.mjs` |
| `tests/` | `businessTasksBrowser.mjs`、`p3Hub.test.js`、`p3Recovery.test.js`、`phase35WorkflowBrowser.mjs`、`phase3WorkflowBrowser.mjs`、`r5Desktop.test.js` |
| `tests/helpers/` | `p3ServiceSql.mjs`、`preV35Checksums.ts` |
| `tests/typescript/` | `businessTaskAccess.test.ts`、`businessTaskSchema.test.ts`、`businessTaskStore.test.ts`、`businessTaskWorkflow.test.ts`、`businessTasksHttp.test.ts`、`p35MultiUserIsolation.test.ts`、`p35MultiUserRecovery.test.ts` |
