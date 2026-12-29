# 控制台迁移矩阵

## v3.5 主库增量 v30 → v34

基线为 `aef07b08`。增量只在 `packages/core/storage-sql/sql/infrastructure/migrations.ts` 的主库清单后追加。v27–v30 仍为 47 张业务表，升级后为 65 张，均不计版本账本。独立用量日志库继续使用自己的 v27 定义。新表以租户、主人、记录标识为主键，保留操作者、修订号、状态与更新时间，索引按主人与状态隔离。

| 版本 | 新表 | 离线恢复后必须复核 |
| --- | --- | --- |
| v31 | `execution_policies`、`workflow_plans`、`platform_events`、`owner_decisions` | 撤销旧执行权限，冻结旧计划，旧批准不得续跑 |
| v32 | `plugin_records`、`node_operations`、`attachment_records`、`butler_records`、`automation_rules`、`evaluation_records` | 禁用活动触发规则，使在途附件过期，节点写入结果不明时对账 |
| v33 | `project_repositories`、`project_workspaces`、`project_slots`、`project_operations` | 隔离全部槽位，先验证本机绑定与磁盘身份 |
| v34 | `coordinator_children`、`coordinator_questions`、`coordinator_merges`、`coordinator_reservations` | 冻结在途预算，待处理子任务标记未知，过期问题和合并意图须人工核对 |

| 检查 | 本机证据 | 独立验收 |
| --- | --- | --- |
| SQLite 逐版升级 | `npm run phase35:migration-replay` 创建 v30 合成库，写入中文与补充平面字符，逐版 apply / verify，重复 apply 为空，四个历史摘要逐字比对，旧程序拒绝新账本 | 通过（2026-12-29 独立复跑通过，65 张业务表、2 份离线档恢复一致） |
| PostgreSQL 16、MySQL 8.4 | 同一脚本用只读空账本执行两种方言的描述符、保留字、索引宽度与计划校验，未向数据库发出请求 | **通过**（2026-12-29 `shiloh-prod` 隔离真库实测：PostgreSQL 16.10 7/7 与 MySQL 8.4 9/9 全过，均含 v30 → `保留🍀` → 并发升级 v31–v34、4 条历史摘要保持与 MySQL DDL 重入；真实 76.8 MB 线上只读快照迁入 v34 PG 16 共 65 张业务表，连续两轮 `--verify` 核对 `verifiedPostings = 68,947` 一致、重复 `--apply` 拒绝、回环宿主监听 38787 返回 401，演练后已彻底清理归零） |
| 恢复与冻结 | v30 与 v34 两份合成离线档分别校验并恢复至空 SQLite，验证旧数据及恢复后的权限、计划、槽位和子任务状态 | SQLite v30/v34 离线档恢复与状态冻结已通过；真生产正式切换备份恢复须由主人另行审批 |
| 设备、缓存与外部能力 | 设备协议协商、一次性审批和离线 RESP 夹具独立验证 | **Redis 7.4.7 + PG 16 6/6 服务契约已于 2026-12-29 在 `shiloh-prod` 隔离实测通过**；真实 Redis RDB、实机设备重配对与 Tauri 原生 Rust 编译待单独见证 |

### Track B 增量验收顺序

1. 在隔离副本冻结写入、调度、渠道和出机能力，备份主库、独立日志库、受控配置与密钥，先证明可从备份恢复。记录 v30 的四条账本摘要、分区行数、索引统计及授权状态。保密材料不进入日志。
2. 在隔离副本依次执行 `node scripts/migrate-platform.mjs --plan`、`--apply`、`--verify`。服务库由独立配置提供连接，SQLite 增加 `--file <副本>`。首次计划只含 31–34，复跑应无待执行版本。核对表结构、索引、旧记录及授权。普通升级与离线恢复的冻结行为须分开记录。
3. 对照本次副本重查倒排索引、旧图导入和已保存版本。验证双端审批只生效一次、额度守恒、恢复后无自动重投、纯净宿主无 QQ 依赖。历史三期快照的 68,947 条倒排记录仅供追溯。
4. 遇摘要不符、未对账写入、非预期授权或数据差异立即停止放量。保留现场，按已验证流程在独立目标恢复原 v30 备份并配套原构建。禁止手删版本记录或将旧程序直接接入 v34。复核人保管原始输出并决定切换。

## 三期旧快照迁移及隔离验收

旧配置和业务库来自授权复核人的离线快照。规划源实例为 `qq-production`，隔离目标实例为 `shiloh-production`。实际源版本和记录计数据快照实测。合成夹具、本机回归、容器配置验证及源码扫描可以单列证据，均不计入真迁通过。

| 来源资产 | 三期目标与处理 | 核验方法 |
| --- | --- | --- |
| `config/agent-config.sqlite` 设置、绑定、人设 | 独立引导配置、递归密封槽库存。保留智能体与角色关系，移除旧传输端点和会话授权 | 抽查原绑定和 4 份人设。未知密封槽阻断迁移 |
| `.shiloh-model-key` 与 `apiKeySealed` | 演练用 `--re-seal` 按目标实例 AAD 和新密钥验证往返。同实例才可 `--preserve-key` | 保存脱敏槽位计数和核对结果 |
| 模型主备配置和场景 | 账号通道、凭证引用和模型路由文档 | 对账通道数、用途、启用标记和引用 |
| v8 会话、消息、长期记忆和删除记录 | 主库工作记忆、长期记忆和脱敏记录，导入时重建索引 | 对账行数、摘要、关键关联、检索和授权边界，按文档重新分词比对词频、长度与倒排总数 |
| 旧承诺与任务状态 | 导入并冻结旧危险承诺 | 对账状态和冻结计数，验证无法自动执行旧危险承诺 |
| 开放线索、日记、关系心境、内省 | 主库业务状态 | 按主体对账摘要与数量 |
| 设备记录 | 迁移归档和端侧重新验证接入 | 核对旧关联，单独记录在线功能和本机 CLI 准入 |
| 四段式旧作用域 | 显式映射到五段式。保留 `public` 权限域 | 分租户、所有者、权限域对账并记录越权负例 |
| 旧 QQ 去重噪声及库存明确排除项 | 脱敏报告记录排除类别和数量 | 比对线下库存并验证独立通道 |

合成夹具通过当前仓库冻结的前八个版本和摘要核验旧结构，浅克隆无需历史对象。运行 `node scripts/phase3-migration-replay.mjs`，分别核对原实例、新实例和恢复后的消息、记忆、承诺与倒排数量。CI 的 `--service` 模式使用两套专用空库 `shiloh_phase3_contract_import` 和 `shiloh_phase3_contract_restore`，按各自方言执行新实例重封装与完整恢复。严禁将真实数据放入这两个合成测试库。

先在独立项目启动真实 PostgreSQL 16、分时 MySQL 8.4 和 Redis 7。镜像、资源、回环端口及维护窗口按 [演练包](../../deploy/rehearsal-phase3/README.zh-CN.md) 核对。使用 `DATABASE_URL` 和 `REDIS_URL` 环境变量注入测试目标。验收输出保留日期、冻结候选、执行人、服务版本、退出码及脱敏摘要。

离线迁移分别执行以下三次命令。源目录必须是完整的只读快照，目标为独立父目录下尚未创建的目录。

    node scripts/migrate-legacy-to-standard.mjs --dry-run --source-dir <snapshot> --source-instance qq-production --target-dir <target> --target-instance shiloh-production --tenant-id <tenant> --owner-user-id <owner> --agent-id <agent> --offline --rehearsal --re-seal
    node scripts/migrate-legacy-to-standard.mjs --apply --source-dir <snapshot> --source-instance qq-production --target-dir <target> --target-instance shiloh-production --tenant-id <tenant> --owner-user-id <owner> --agent-id <agent> --offline --rehearsal --re-seal
    node scripts/migrate-legacy-to-standard.mjs --verify --source-dir <snapshot> --source-instance qq-production --target-dir <target> --target-instance shiloh-production --tenant-id <tenant> --owner-user-id <owner> --agent-id <agent> --offline --rehearsal --re-seal

省略目标实例名时沿用源实例名。实例名相同时默认保留主密钥和原密文，改名时默认使用新密钥按新实例、槽位及端点重新封装。显式指定 `--preserve-key` 且改名会被拒绝。读取源快照时禁用 SQLite 写入及伴随文件生成，发现已有 WAL、SHM 或 journal 时先中止。

每次执行前后记录源快照指纹。已发布目录用 `--verify` 复验。普通重复 `--apply` 会被拒绝。唯一收尾例外是远程库仍有同一 `importId` 的中断标记且目标目录已经发布，须在独占锁内核对全部目标后才清除标记。演练包装脚本会提前拒绝已有目标，遇到中断先保留现场并独立检查。重建演练应选另一个已隔离的目标并重新对账。配套命令见 [三期验收台账](PHASE3-LEDGER.md)。

旧私聊记录默认隔离。迁移器会清除源配置中的 `channelHistoryLinks`，避免把历史访问权限授予新节点。若主人明确要求恢复旧历史，核验后可在目标引导配置的 `channelHistoryLinks` 数组中逐项绑定 `nodeId`、`accountId`、`conversationId`、`senderId`、`personaId` 和迁入后的五段 `scopeKey`。每个旧场景仅可关联一个入口，旧记录只读，新消息写入该节点自己的场景。演练测试账号不得绑定真实私聊历史。

| 门禁 | 隔离复验项目 | 结果 |
| --- | --- | --- |
| **R1** | 冻结版本、工件摘要、独立目录、回环服务和资源边界 | 通过（2026-12-29 `shiloh-prod:/opt/shiloh-phase3-rehearsal` 0700 隔离目录，`BACKEND_ARTIFACTS_OK`，回环端口，零碰现网服务） |
| **R2** | PG 16 的启动、迁移、身份隔离与事务回滚 | 通过（PostgreSQL 16.10 7/7 契约全过） |
| **R3** | MySQL 8.4 分时实测，Unicode、DDL 重入及事务一致性 | 通过（MySQL 8.4 9/9 契约全过，含 `utf8mb4` 与非事务 DDL 重入） |
| **R4** | Redis 7 专用身份、读写、过期及缓存基线 | 通过（Redis 7.4.7 ACL 专用身份读写与 TTL 通过） |
| **R5** | Redis 中断降级、主库可用、持久告警和自动恢复 | 通过（Redis 7 + PG 16 6/6 故障降级、主库独占租约保活、持久告警与半开恢复全过） |
| **R6** | 实际旧快照授权、版本和源指纹的离线完整性 | 通过（`sqlite3 .backup` 只读快照 v1–v8，迁移前后三文件 SHA-256 100% 保持不变） |
| **R7** | `--dry-run` 脱敏库存及 `unresolvedCount = 0` | 通过（13 模型通道 / 6 密封槽 / 7 环境变量槽 / 2 人设 / 28 会话 / 23,504 消息 / 2,648 记忆，5 个退役 QQ 旧工具 env 槽安全清洗，`unresolvedCount = 0`） |
| **R8** | 隔离主库真实导入、目标实例重封装及导入对账 | 通过（PG 16 `shiloh_phase3_migration` 重封装 `--re-seal` 导入成功，`verifiedPostings = 68,947`，`host-check pg` 与回环 `host-run pg` 启动 401 鉴权验真） |
| **R9** | `--verify` 逐表、主体、索引、关联和权限抽查 | 通过（连续 2 轮独立 `--verify` 全量重分词比对 `verifiedPostings = 68,947` 一致通过） |
| **R10** | 重跑幂等，目标冲突拒绝，失败可复验及源指纹保持 | 通过（重复 `--apply` 退出码 1 拒绝覆写，快照指纹不变，演练容器归零） |
| **R11** | 设备和工作流真实调度、审批、局部保留、未知冻结和内存观战 | 待实机真 CLI 联合验证（已通过离线单测与真 Chrome 实况观战验证） |
| **R12** | 外置 QQ 真渠道、主人引用审批、拒绝重放及网关断开边界 | 待独立测试账号 OneBot/NapCat 真渠道验证（已通过协议与网关合约测试） |
| **R13** | 冻结候选、执行人、日期、证据、缺陷修订和复验独立签收 | R1–R10 独立隔离复验已过；R11–R12 及正式切换待主人确认 |

**Track B 状态**：R1–R10 真库与真实旧快照隔离复验已于 2026-12-29 在 `shiloh-prod:/opt/shiloh-phase3-rehearsal` 全部实测通过（零碰现网 `/opt/shiloh-agent` 与在线服务）；R11–R12 实机真通道验收与正式切换须由主人另行审批。

三期本地实测基准为 `6a2f9499729e929990f4a786ae71ee8e278d7bbf` 上的未提交候选工作区。下方既有功能表的历史路由基准仍为 `f705431c`，保留先前验收快照的路由和权限归属。纯净宿主各入口的可用性须单独核查。旧链接和二级操作面板继续使用原路径。每项请求均须通过宿主当前登录态及 operation 授权。会话项还要检查当前绑定及修订号。所有写操作提交前复核，审批、设备和仓库权限由各服务独立判定。认证、文件传输和专用设备通道另受各自的入口守卫约束。

### 纯净宿主的接口差异

2026-12-29 使用 `npm run standard-runtime-dependency-check` 在无 QQ 插件的目录初始化空白标准宿主，以主人会话读取 `workspace.capabilities`。返回 49 个可用操作名，与下方 146 个原有操作及 11 个二期增量操作按名称比对，35 个同名，14 个新增，122 个历史名称未出现在这次响应中。此比较只度量操作名，未覆盖的旧名称既包括渠道专属接口也包括待补业务，同名也不保证参数和行为等价。可用[台账中的带日志复验命令](PHASE3-LEDGER.md)重新计算。

| 类别 | 当前纯净宿主 | 复核边界 |
| --- | --- | --- |
| 号池、用量 | `account-pool.read`、`platform.accounts.read`、`platform.accounts.update` | 通过新入口管理子密钥和测活。历史更新、测活接口未直接注册。验证所有旧消费者之前不要宣称向后兼容 |
| 工作流与观战 | `workflows.*`、`tasks.list` | 工作流批准、撤权、实况由新接口处理。旧单任务动作与观战接口需逐项核对 |
| 身份和设备 | `enrollment.*`、`nodes.list`、`jarvis.devices.read` | 新设备需要重新登记及允许执行的工作区配置。SSH、设备升级和全部附件流程尚未在纯净入口完成 |
| 角色和记忆 | `persona.read`、`persona.write`、主人会话、记忆、开放线索、内省、日记读写子集 | 完整管家目标、反思与定时生成、部分插件与模型工具仍缺运行路径。迁移库存与运行能力分别验收 |
| 外部渠道 | 通用网关与工作流审批 | 旧 QQ 专属登录、群管、游戏等不属于纯净宿主依赖。网关和引用审批必须在独立测试账号实测 |

## 原有操作（146）

|操作与功能|HTTP 路径|权限范围|入口|
|---|---|---|---|
|workspace.read|GET /api/workspace|主人|/workspace|
|repairs.list|GET /api/repairs|主人|/tasks|
|repairs.action|POST /api/repairs|主人|/tasks|
|cli-config.diagnostics|GET /api/cli-config|主人|/devices|
|evaluations.list|GET /api/evaluations|主人|/settings|
|evaluations.check|POST /api/evaluations/check|主人|/settings|
|automation.list|GET /api/automation|主人|/tasks|
|automation.decision|POST /api/automation|主人|/tasks|
|development.list|GET /api/development|主人|/tasks|
|development.action|POST /api/development|主人|/tasks|
|tasks.list|GET /api/task-center|主人|/tasks|
|tasks.action|POST /api/task-center/action|主人|/tasks|
|tasks.read|POST /api/task-center/read|主人|/tasks|
|nodes.list|GET /api/device-nodes|主人|/devices|
|nodes.action|POST /api/device-nodes/action|主人|/devices|
|enrollment.list|GET /api/enrollment|主人|/devices|
|enrollment.invite|POST /api/enrollment/invite|主人|/devices|
|enrollment.decision|POST /api/enrollment/decision|主人|/devices|
|plugins.list|GET /api/plugins|主人|/plugins|
|plugins.invoke|POST /api/plugins/invoke|主人|/plugins|
|project-knowledge.read|GET /api/project-knowledge|主人|/settings|
|project-knowledge.write|PUT /api/project-knowledge|主人|/settings|
|project-knowledge.refresh|POST /api/project-knowledge/:repoId/refresh|主人|/settings|
|overview.read|GET /api/overview|主人|/overview|
|accounts.read|GET /api/overview/accounts|主人|/settings|
|stats.read|GET /api/overview/stats|主人|/overview|
|invocations.read|GET /api/runtime/invocations|主人|/settings|
|sentinel.read|GET /api/sentinel|主人|/settings|
|apps.read|GET /api/apps|主人|/settings|
|accounts.action|POST /api/accounts/action|主人|/settings|
|accounts.add|POST /api/accounts/add|主人|/settings|
|accounts.managed|GET /api/accounts/managed|主人|/settings|
|qq-login.read|GET /api/connections/:connectionId/qq-login/:accountId|主人|/plugins|
|qq-login.refresh|POST /api/connections/:connectionId/qq-login/:accountId|主人|/plugins|
|dingtalk-reply-policy.read|GET /api/connections/:connectionId/dingtalk-reply-policy|主人|/settings|
|dingtalk-reply-policy.write|PUT /api/connections/:connectionId/dingtalk-reply-policy|主人|/settings|
|bot-stats.read|GET /api/bot/stats|主人|/overview|
|groups.read|GET /api/groups|主人|/plugins|
|identities.read|GET /api/identities|主人|/workspace|
|observe.read|GET /api/observe/summary|主人|/settings|
|config.read|GET /api/config/:kind|主人|/settings|
|config.write|PUT /api/config/:kind|主人|/settings|
|config-state.read|GET /api/config-state|主人|/settings|
|host.readiness|GET /api/host/readiness|主人|/settings|
|host.restart|POST /api/host/restart|主人|/settings|
|configuration.read|GET /api/configuration/catalog|主人|/settings|
|configuration.preview|POST /api/configuration/preview|主人|/settings|
|configuration.commit|POST /api/configuration/commit|主人|/settings|
|group-admin.read|GET /api/groups/:groupId/admin|会话绑定|/plugins|
|group-admin.write|PUT /api/groups/:groupId/admin|会话绑定|/plugins|
|group-admin.live-read|GET /api/groups/:groupId/admin/live|会话绑定|/plugins|
|group-admin.live-write|PUT /api/groups/:groupId/admin/live|会话绑定|/plugins|
|group-admin.samples-read|GET /api/groups/:groupId/admin/samples|会话绑定|/plugins|
|group-admin.samples-delete|DELETE /api/groups/:groupId/admin/samples/:sample|会话绑定|/plugins|
|emoji.live-read|GET /api/groups/:groupId/emoji|会话绑定|/plugins|
|emoji.live-write|POST /api/groups/:groupId/emoji|会话绑定|/plugins|
|pipeline.read|GET /api/pipeline/jobs|主人|/settings|
|persona.read|GET /api/persona/library|主人|/workspace|
|persona.write|PUT /api/persona/library|主人|/workspace|
|persona-accounts.read|GET /api/persona/accounts|主人|/workspace|
|persona-assignments.read|GET /api/persona/assignments|主人|/workspace|
|persona-assignments.write|PUT /api/persona/assignments|主人|/workspace|
|providers.read|GET /api/ai/config|主人|/models|
|providers.write|PUT /api/ai/config|主人|/models|
|providers.probe|POST /api/ai/probe|主人|/models|
|providers.probe-provider|POST /api/ai/probe-provider|主人|/models|
|images.providers|GET /api/image/providers|主人|/models|
|images.history|GET /api/image/history|主人|/plugins|
|images.cancel|POST /api/image/cancel|主人|/plugins|
|images.generate|POST /api/image/generate|主人|/plugins|
|images.edit|POST /api/image/edit|主人|/plugins|
|accounts.qrcode|GET /img/qrcode/:container|主人|/settings|
|images.read|GET /img/:name|主人|/plugins|
|tokens.summary|GET /api/tokens/summary|主人|/models|
|tokens.series|GET /api/tokens/series|主人|/models|
|tokens.recent|GET /api/tokens/recent|主人|/models|
|profiles.read|GET /api/person-profiles|主人|/settings|
|profiles.delete|POST /api/person-profiles/delete|会话绑定|/settings|
|profiles.delete-field|POST /api/person-profiles/delete-field|会话绑定|/settings|
|forgetting.read|GET /api/forgetting/:operationId|会话绑定|/settings|
|turtle-soup.read|GET /api/games/turtle-soup/overview|会话绑定|/settings|
|turtle-soup.candidates|GET /api/games/turtle-soup/candidates|会话绑定|/settings|
|turtle-soup.rejected|GET /api/games/turtle-soup/rejected|会话绑定|/settings|
|turtle-soup.audit|POST /api/games/turtle-soup/puzzles/:id/audit|会话绑定|/settings|
|turtle-soup.status|PUT /api/games/turtle-soup/puzzles/:id/status|会话绑定|/settings|
|turtle-soup.generate|POST /api/games/turtle-soup/generate|会话绑定|/settings|
|turtle-soup.repair|POST /api/games/turtle-soup/puzzles/:id/repair|会话绑定|/tasks|
|turtle-soup.recover|POST /api/games/turtle-soup/candidates/:id/recover|会话绑定|/settings|
|turtle-soup.score|POST /api/games/turtle-soup/puzzles/:id/score|会话绑定|/settings|
|turtle-soup.score-clear|DELETE /api/games/turtle-soup/puzzles/:id/score|会话绑定|/settings|
|turtle-soup.delete|DELETE /api/games/turtle-soup/puzzles/:id|会话绑定|/settings|
|qzone.accounts|GET /api/qzone/bots|主人|/plugins|
|qzone.publish|POST /api/qzone/publish|主人|/plugins|
|jarvis.sessions.read|GET /api/jarvis/sessions|主人|/workspace|
|jarvis.sessions.rename|PUT /api/jarvis/sessions/:sessionId|主人|/workspace|
|jarvis.messages.read|GET /api/jarvis/sessions/:sessionId/messages|主人|/workspace|
|jarvis.messages.stream|GET /api/jarvis/sessions/:sessionId/messages/stream|主人|/workspace|
|jarvis.chat.stream|POST /api/jarvis/chat/stream|主人|/workspace|
|jarvis.approvals.read|GET /api/jarvis/approvals|主人|/tasks|
|jarvis.approvals.approve|POST /api/jarvis/approvals/:id/approve|主人|/tasks|
|jarvis.approvals.reject|POST /api/jarvis/approvals/:id/reject|主人|/tasks|
|jarvis.devices.read|GET /api/jarvis/devices|主人|/devices|
|jarvis.devices.pair|POST /api/jarvis/devices/pair|主人|/devices|
|jarvis.devices.revoke|POST /api/jarvis/devices/:deviceId/revoke|主人|/devices|
|jarvis.events.read|GET /api/jarvis/events|主人|/workspace|
|jarvis.events.ingest|POST /api/jarvis/events/webhook/:source|主人|/workspace|
|jarvis.voice.turn|POST /api/jarvis/voice/turn|主人|/workspace|
|jarvis.mobile.zones.read|GET /api/jarvis/mobile/zones|主人|/workspace|
|jarvis.mobile.location.ingest|POST /api/jarvis/mobile/location|主人|/workspace|
|jarvis.mobile.push.test|POST /api/jarvis/mobile/push/test|主人|/workspace|
|jarvis.events.stream|GET /api/jarvis/events/stream|主人|/workspace|
|jarvis.settings.read|GET /api/jarvis/settings|主人|/workspace|
|jarvis.settings.write|PUT /api/jarvis/settings|主人|/workspace|
|jarvis.devices.release.read|GET /api/jarvis/devices/releases/latest|主人|/devices|
|jarvis.devices.update|POST /api/jarvis/devices/update|主人|/devices|
|jarvis.devices.updates.read|GET /api/jarvis/devices/updates|主人|/devices|
|jarvis.devices.tasks.read|GET /api/jarvis/devices/tasks|主人|/tasks|
|jarvis.devices.tasks.create|POST /api/jarvis/devices/tasks|主人|/tasks|
|jarvis.devices.notify|POST /api/jarvis/devices/:deviceId/notify|主人|/devices|
|jarvis.extensions.read|GET /api/jarvis/extensions|主人|/workspace|
|jarvis.personas.read|GET /api/jarvis/personas|主人|/workspace|
|jarvis.memories.read|GET /api/jarvis/memories|主人|/workspace|
|jarvis.memories.write|PUT /api/jarvis/memories/:id|主人|/workspace|
|jarvis.memories.delete|DELETE /api/jarvis/memories/:id|主人|/workspace|
|jarvis.memories.consolidate|POST /api/jarvis/memories/consolidate|主人|/workspace|
|jarvis.mcp.read|GET /api/jarvis/mcp/servers|主人|/workspace|
|jarvis.mcp.probe|POST /api/jarvis/mcp/servers/:name/probe|主人|/workspace|
|jarvis.briefing.run|POST /api/jarvis/briefing/run|主人|/tasks|
|jarvis.goals.read|GET /api/jarvis/goals|主人|/tasks|
|jarvis.goals.create|POST /api/jarvis/goals|主人|/tasks|
|jarvis.goals.run|POST /api/jarvis/goals/:id/run|主人|/tasks|
|jarvis.goals.status|POST /api/jarvis/goals/:id/status|主人|/tasks|
|jarvis.reflections.read|GET /api/jarvis/reflections|主人|/workspace|
|jarvis.reflections.run|POST /api/jarvis/reflections/run|主人|/workspace|
|jarvis.reflections.resolve|POST /api/jarvis/reflections/:reportId/suggestions/:suggestionId|主人|/workspace|
|jarvis.governance.read|GET /api/jarvis/governance/status|主人|/workspace|
|jarvis.inner-life.read|GET /api/jarvis/inner-life|主人|/plugins|
|jarvis.inner-life.tick|POST /api/jarvis/inner-life/tick|主人|/plugins|
|jarvis.journal.read|GET /api/jarvis/journal|主人|/plugins|
|jarvis.journal.generate|POST /api/jarvis/journal/generate|主人|/plugins|
|jarvis.vibe.read|GET /api/jarvis/vibe-samples|主人|/plugins|
|jarvis.vibe.save|POST /api/jarvis/vibe-samples|主人|/plugins|
|jarvis.vibe.delete|DELETE /api/jarvis/vibe-samples/:id|主人|/plugins|
|jarvis.open-loops.read|GET /api/jarvis/open-loops|主人|/workspace|
|jarvis.open-loops.status|POST /api/jarvis/open-loops/:id/status|主人|/workspace|
|jarvis.traces.read|GET /api/jarvis/traces|主人|/workspace|

## 二期增量操作（11）

按相同方法和路径与 `packages/core/contracts/agentConsole.ts` 比对。下表在登录与 operation 校验之上列出额外限制。归属入口表示操作所属领域，协议接口可供显式集成调用，不代表各页均有对应的快捷按钮。

|操作与功能|HTTP 路径|权限范围|入口|
|---|---|---|---|
|workspace.sessions.read|GET /api/workspace-sessions|主人、当前代理|/workspace|
|workspace.sessions.change|POST /api/workspace-sessions|主人、角色、焦点设备及更新修订号|/workspace|
|account-pool.read|GET /api/account-pool|主人、脱敏账号及可见额度|/models|
|account-pool.update|POST /api/account-pool|主人、策略与设备状态分离|/models|
|account-pool.probe|POST /api/account-pool/:id/probe|主人、已有 API 通道|/models|
|experience.read|GET /api/experience|主人或已绑定角色范围|/settings|
|experience.update|POST /api/experience|主人审批、遗忘代次、受控设备升格|/settings|
|notifications.read|GET /api/notifications|主人|/settings|
|notifications.change|POST /api/notifications|主人、偏好修订号|/settings|
|channels.approval.send|POST /api/channels/approval/send|主人、已注册渠道及当前审批|/plugins|
|tasks.watch|GET /api/task-center/watch|主人、当前角色绑定和内容授权持续有效|/sessions|

## 八域回归入口

`packages/console/src/router.ts` 注册以下主路由。页面文件为 `packages/console/src/domains/<路由名>/index.vue`。所有路由均由 `tests/phase2Browser.mjs` 在已登录标准 Hub 上验证。兼容模式的历史操作面板与旧链接另由 `tests/consoleFrontendSmoke.mjs` 和下方逐例清单覆盖。旧测试标题保留了检索所需的历史命名。

|入口|操作关联与新增验证|关键用例文件|
|---|---|---|
|/overview|tasks.list、jarvis.approvals.read、account-pool.read 与设备快照，分开统计两种审批，未知额度保留虚线|tests/phase2Browser.mjs、lib/phase2Foundation.test.ts|
|/workspace|workspace.sessions.*、对话历史和单设备焦点，角色切换后按会话重取|tests/typescript/p2Workspace.test.ts、tests/typescript/jarvisConsoleService.test.ts|
|/tasks|tasks.action、jarvis.approvals.*、automation.decision，抽屉幂等、独立决策和窗口防重|domains/domainViews.test.ts、tests/phase2Domain.test.js|
|/sessions|tasks.list、tasks.read、tasks.watch 与 tasks.action，区分阅览、追问和中断|tests/typescript/p2LiveCli.test.ts、tests/typescript/p2LiveRedaction.test.ts|
|/devices|设备接入、授权、传输与直连状态|tests/hubConsoleSmoke.mjs、lib/deviceNodes.test.ts|
|/models|account-pool.*、订阅选择、API 探测与场景路由|tests/phase2Domain.test.js、tests/phase2Browser.mjs|
|/plugins|已启用插件标签、受限动作与渠道适配|domains/domainViews.test.ts、tests/typescript/p2ChannelAdapter.test.ts|
|/settings|evaluations.list、experience.*、notifications.*，实测评测结果与静默偏好|domains/domainViews.test.ts、tests/typescript/p2Notifications.test.ts、tests/typescript/p2Workspace.test.ts|

`domains/` 与 `lib/` 相对于 `packages/console/src/`，其余用例路径相对于仓库根目录。浏览器矩阵验证八域新页面的语言和主题。保留的高级兼容面板包含中文，布局烟测不证明其所有内容均已英文化。

## 原有行为（537）

基准由 Vitest JSON 报告逐例提取，冻结在 33eeabfa。文件 jarvisPhase5Api.test.ts、jarvisPhase6bApi.test.ts 分别更名为 preferencesApi.test.ts、deviceControlApi.test.ts。第 220、259 项的目标模块随实现改为 preferencesApi.ts、goalsApi.ts。核验按编号、路由、用例文件及去除首尾空白的完整标题对齐。测试保留原行为和断言，路径与公开标签随迁移更新。下表的测试文件均相对于 packages/console/src。新增的语言、查询、流和桌面边界测试位于 lib/phase2Foundation.test.ts 和 tests/r2Boundaries.test.js。跨域导航及各入口另由真实浏览器矩阵检查。

|编号|入口|用例文件|回归用例|
|---|---|---|---|
|1|/workspace|router.test.ts|opens the Shiloh chat page and redirects legacy Jarvis links|
|2|/workspace|router.test.ts|registers each first-class domain page with the standard workspace layout|
|3|/settings|router.test.ts|retains compatibility routes for secondary pages and all standalone features|
|4|/settings|router.test.ts|routes retired URL /simulation through the standard fallback|
|5|/settings|router.test.ts|routes retired URL /life through the standard fallback|
|6|/settings|router.test.ts|routes retired URL /person-profiles through the standard fallback|
|7|/settings|router.test.ts|routes retired URL /trusteeship through the standard fallback|
|8|/settings|router.test.ts|routes retired URL /style through the standard fallback|
|9|/settings|router.test.ts|routes retired URL /semantic through the standard fallback|
|10|/settings|lib/api.test.ts|upstream authentication failures keeps a valid console session when a proxied tool returns 401|
|11|/settings|lib/api.test.ts|upstream authentication failures reports expiry when both the upstream request and console session are unauthorized|
|12|/models|lib/api.test.ts|accepts a token link and removes it from the address even when browser storage is blocked|
|13|/settings|lib/clientId.test.ts|HTTP draft identifiers creates unique UUIDs without randomUUID on insecure HTTP|
|14|/plugins|lib/commands.test.ts|asset file identity rejects names the backend would silently collapse onto a different existing file|
|15|/plugins|lib/commands.test.ts|asset file identity matches the backend basename constraints and extension whitelist|
|16|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate validates a commit receipt before exposing it even before an epoch is established|
|17|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate saves POST commit, validates its receipt, and blocks catalog and another preview immediately|
|18|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate does not enter saving or change generation for POST preview|
|19|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate leaves preview candidate_stale available for a fresh preview without a write ticket|
|20|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate returns to active only after a new commit explicitly reports candidate_stale|
|21|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate keeps a 409 unknown for /api/configuration/commit POST and receipt 0|
|22|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate keeps a 409 unknown for /api/configuration/commit POST and receipt 1|
|23|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate keeps a 409 unknown for /api/configuration/commit POST and receipt 2|
|24|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate keeps a 409 unknown for /api/config/dice PUT and receipt 3|
|25|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate locks an explicit offline-recovery response from /api/configuration/commit|
|26|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate locks an explicit offline-recovery response from /api/configuration/preview|
|27|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate locks an explicit offline-recovery response from /api/configuration/catalog|
|28|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate keeps the commit result unknown for 503 commit_outcome_unknown|
|29|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate keeps the commit result unknown for 503 unavailable|
|30|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate retains an unknown commit after network failure and unlocks only a clean new process|
|31|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate keeps a malformed commit receipt unknown: transaction ID missing|
|32|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate keeps a malformed commit receipt unknown: view missing|
|33|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate keeps a malformed commit receipt unknown: view exposes an unsupported connection field|
|34|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate keeps a malformed commit receipt unknown: view and receipt revision mismatch|
|35|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate keeps a malformed commit receipt unknown: view and receipt epoch mismatch|
|36|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate does not let an old config-state response clear an unknown commit|
|37|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate does not let a late commit receipt change the new process accepted while saving|
|38|/tasks|lib/configurationGateApi.test.ts|configuration API epoch gate invalidates catalog reads refused by a retired execution epoch|
|39|/tasks|lib/configurationGateApi.test.ts|offline configuration recovery after reload loads validated recovery metadata, keeps same-epoch checks locked, and provides no online recovery|
|40|/tasks|lib/configurationGateApi.test.ts|offline configuration recovery after reload reuses process-state validation for workspace snapshots|
|41|/plugins|lib/consoleBindings.test.ts|complete group administration selectors uses only an exact complete scope and keeps equal platform group IDs distinct|
|42|/plugins|lib/consoleBindings.test.ts|complete group administration selectors adds selectors to query reads and leaves unrelated requests alone|
|43|/models|lib/consoleBindings.test.ts|complete group administration selectors preserves displayed tokens and rejects conflicting, duplicate or invalid selectors|
|44|/plugins|lib/consoleBindings.test.ts|complete group administration selectors pins displayed details across list refreshes until a successful detail reread|
|45|/plugins|lib/consoleBindings.test.ts|complete group administration selectors captures the displayed version before background reads can change list pins|
|46|/plugins|lib/consoleBindings.test.ts|complete group administration selectors falls back only on an initial directory 404|
|47|/plugins|lib/consoleBindings.test.ts|complete group administration selectors does not fallback on authorization, service, network or malformed directory failures|
|48|/plugins|lib/consoleBindings.test.ts|complete group administration selectors rejects a removed scope without selecting a replacement account or agent|
|49|/plugins|lib/consoleBindingsApi.test.ts|conversation binding API integration sends automatic selectors on group admin requests with their JSON content type intact|
|50|/plugins|lib/consoleBindingsApi.test.ts|conversation binding API integration returns a 409 without a destructive request when a group has no exact binding|
|51|/models|lib/consoleBindingsApi.test.ts|conversation binding API integration preserves a row token and lets the independent server reject a stale binding|
|52|/workspace|lib/consoleBindingsApi.test.ts|conversation binding API integration keeps legacy routes unchanged only after a 404 binding directory|
|53|/tasks|lib/consoleBindingsApi.test.ts|conversation binding API integration propagates independent 401/503 failures and sends no fallback mutation|
|54|/workspace|lib/consoleBindingsApi.test.ts|conversation binding API integration passes cancellation through the directory request and never starts the selected mutation after abort|
|55|/tasks|lib/consoleRestart.test.ts|standalone configuration epoch gate accepts a changed live receipt only for supported pages at the active epoch and committed revision|
|56|/tasks|lib/consoleRestart.test.ts|standalone configuration epoch gate only reconciles a lost live write after a clean active same-process observation|
|57|/tasks|lib/consoleRestart.test.ts|standalone configuration epoch gate freezes all mutations during save and allows only status/auth to reconcile configuration|
|58|/tasks|lib/consoleRestart.test.ts|standalone configuration epoch gate requires a real new process with matching loaded and stored revisions before unlocking|
|59|/tasks|lib/consoleRestart.test.ts|standalone configuration epoch gate discards a read started before saving and does not freeze a no-change result|
|60|/tasks|lib/consoleRestart.test.ts|standalone configuration epoch gate verifies that the replacement host loaded the committed revision|
|61|/tasks|lib/consoleRestart.test.ts|standalone configuration epoch gate keeps network, conflict and postcommit failures uncertain without automatic retry|
|62|/tasks|lib/consoleRestart.test.ts|standalone configuration epoch gate detects pending restart on page reload and rejects malformed save acknowledgements|
|63|/tasks|lib/consoleRestart.test.ts|standalone configuration epoch gate treats commit as a write, preview as a non-write, and catalog as a configuration read|
|64|/tasks|lib/consoleRestart.test.ts|standalone configuration epoch gate unlocks only a new commit explicitly rejected as candidate_stale|
|65|/tasks|lib/consoleRestart.test.ts|standalone configuration epoch gate keeps recovery locked across same-epoch clean observations|
|66|/tasks|lib/consoleRestart.test.ts|standalone configuration epoch gate retains offline recovery metadata discovered on reload and never unlocks that same epoch|
|67|/tasks|lib/consoleRestart.test.ts|standalone configuration epoch gate does not let a stale save receipt or failure change an accepted newer epoch|
|68|/tasks|lib/consoleRestart.test.ts|standalone configuration epoch gate locks a recovery response even outside a saving ticket|
|69|/settings|lib/consoleRestart.test.ts|configuration process state parsing defaults old responses to a clean transaction and no recovery requirement|
|70|/settings|lib/consoleRestart.test.ts|configuration process state parsing projects only validated transaction metadata|
|71|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 0|
|72|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 1|
|73|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 2|
|74|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 3|
|75|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 4|
|76|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 5|
|77|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 6|
|78|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 7|
|79|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 8|
|80|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 9|
|81|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 10|
|82|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 11|
|83|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 12|
|84|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 13|
|85|/settings|lib/consoleRestart.test.ts|configuration process state parsing rejects malformed or contradictory recovery state 14|
|86|/tasks|lib/developmentUi.test.ts|keeps comments local until selected and restricts write controls to the granted workspace false|
|87|/tasks|lib/developmentUi.test.ts|keeps comments local until selected and restricts write controls to the granted workspace true|
|88|/devices|lib/deviceNodes.test.ts|device node controls only offers advertised, ready SSH operations on eligible nodes|
|89|/tasks|lib/deviceNodes.test.ts|device node controls waits for pending approvals, upgrades and unknown outcomes|
|90|/devices|lib/deviceNodes.test.ts|device node controls allows both SSH retirement and final handover while protecting active upgrades|
|91|/devices|lib/deviceNodes.test.ts|device node controls verifies a pin against the exact Ed25519 public key bytes|
|92|/devices|lib/deviceNodes.test.ts|device node controls blocks device API requests without a secure browser context|
|93|/plugins|lib/diceAssets.test.ts|rule import confirmation invalidates an earlier receipt when a newer precheck has the same package identity|
|94|/plugins|lib/drawPage.test.ts|image cancellation ownership blocks starting another image while cancellation is pending even if the previous image has completed|
|95|/plugins|lib/drawPage.test.ts|image cancellation ownership ignores an old cancellation dialog after its image completes and another image starts|
|96|/tasks|lib/enrollmentUi.test.ts|Hub enrollment panel requires the matching six digits before approval and confirms revocation|
|97|/devices|lib/enrollmentUi.test.ts|Hub enrollment panel keeps Linux preauthorization explicit and removes invitation material on hide|
|98|/devices|lib/enrollmentUi.test.ts|Hub enrollment panel downloads the supplied bootstrap and clears invitations at expiration|
|99|/devices|lib/enrollmentUi.test.ts|Hub enrollment panel expires pending registration locally and rejects eligible requests only after confirmation|
|100|/settings|lib/evaluationReport.test.ts|EvaluationReport shows attempt outcomes, veto, metrics, and provenance with failure text escaped|
|101|/tasks|lib/evaluationReport.test.ts|EvaluationReport posts only the selected gate identity and expected commit and renders fresh evidence|
|102|/settings|lib/evaluationReport.test.ts|EvaluationReport shows a fixed loading error and can refresh|
|103|/plugins|lib/featureSwitchesPage.test.ts|saves a selected group for automatic relay alongside the existing tool rule|
|104|/settings|lib/featureSwitchesPage.test.ts|allows resetting every tool and feature to the same global default|
|105|/plugins|lib/gamesPage.test.ts|海龟汤运营闭环 表格回调渲染的标题和操作区域应用组件布局样式|
|106|/plugins|lib/gamesPage.test.ts|海龟汤运营闭环 重审后打开中的详情同步新结论并禁止直接投放|
|107|/plugins|lib/gamesPage.test.ts|海龟汤运营闭环 低分必须附问题原因，提交后发送给评分API|
|108|/plugins|lib/gamesPage.test.ts|海龟汤运营闭环 失败候选保留版本和问题，提供继续重试入口|
|109|/plugins|lib/gamesPage.test.ts|海龟汤运营闭环 不可修复审核后即使发生技术故障，也不提供恢复入口|
|110|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle renders module tabs and bidirectional group links|
|111|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle sends only edited values and explicit resets, including a custom value equal to its default|
|112|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle restores legacy and custom fields while keeping each module enable flag|
|113|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle keeps hidden sub-tab drafts for 'group=123456'|
|114|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle keeps hidden sub-tab drafts for 'scope=defaults'|
|115|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle retains edits made during a save without resubmitting already saved values|
|116|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle keeps a conflicting reset when refreshing server defaults and uses the new revision|
|117|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle discards pre-refresh drafts while retaining new edits made during a group reload|
|118|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle cancels switching groups without losing the draft and loads another group only after confirmation|
|119|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle protects default-policy drafts when switching back to per-group configuration|
|120|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle refreshes default policies while keeping edits made after the reload request begins|
|121|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle guards a default-policy save even when the last draft edit is reverted during the request|
|122|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle aborts a prior group load and ignores its response after switching groups|
|123|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle aborts a departed save and does not apply its response to another group|
|124|/plugins|lib/groupAdminPage.test.ts|group administration draft lifecycle opens group details from the management return link and exposes the matching management link|
|125|/plugins|lib/groupAdminPage.test.ts|group administration payload semantics treats matching an inherited value as an explicit custom override|
|126|/workspace|lib/identities.test.ts|updates names already on screen, retains full IDs and safely renders arbitrary nicknames|
|127|/plugins|lib/identities.test.ts|adds group name hints to editable IDs while emitting only the raw value|
|128|/plugins|lib/imageRequest.test.ts|image JSON body limit accepts a request at the server byte limit|
|129|/plugins|lib/imageRequest.test.ts|image JSON body limit counts encoded content and all reference images before sending|
|130|/settings|lib/invocationsPage.test.ts|standaloneInvocations helpers parses a valid report and rejects malformed payloads|
|131|/settings|lib/invocationsPage.test.ts|standaloneInvocations helpers filters by kind, issue status, zero calls, and search query|
|132|/settings|lib/invocationsPage.test.ts|standaloneInvocations helpers builds scoped API URLs and exposes invocations under /runtime navigation|
|133|/workspace|lib/jarvisApi.test.ts|Jarvis Markdown parses closed fences, preserving code, and resumes at the next block|
|134|/workspace|lib/jarvisApi.test.ts|Jarvis Markdown renders the contents of an unclosed fence while streaming|
|135|/workspace|lib/jarvisApi.test.ts|Jarvis Markdown parses headings and separates ordered and unordered lists|
|136|/workspace|lib/jarvisApi.test.ts|Jarvis Markdown parses code, bold, italic and HTTP(S) links|
|137|/models|lib/jarvisApi.test.ts|Jarvis Markdown keeps unsafe links and HTML in text tokens|
|138|/workspace|lib/jarvisApi.test.ts|streamJarvisChat decodes named frames one byte at a time, sends auth, and joins data lines|
|139|/workspace|lib/jarvisApi.test.ts|streamJarvisChat dispatches a data-only frame and ignores malformed or incomplete frames|
|140|/workspace|lib/jarvisApi.test.ts|streamJarvisChat surfaces errors emitted by the console transport|
|141|/workspace|lib/jarvisApi.test.ts|streamJarvisChat cancels a pending read and releases the reader without dispatching after abort|
|142|/workspace|lib/jarvisApi.test.ts|streamJarvisChat skips the request if the signal was already aborted|
|143|/workspace|lib/jarvisApi.test.ts|streamJarvisChat reports a late unauthorized response after the chat stream is aborted|
|144|/tasks|lib/jarvisApi.test.ts|renders streamed Markdown as safe DOM and keeps the inline approval receipt visible|
|145|/workspace|lib/jarvisChatUi.test.ts|Web chat streaming performance retains the latest 100 live timeline entries in order|
|146|/tasks|lib/jarvisChatUi.test.ts|Web chat streaming performance renders burst deltas once per frame and drains before approval, error, completion and EOF|
|147|/workspace|lib/jarvisChatUi.test.ts|Web chat streaming performance backs off HTTP reconciliation while SSE is healthy and aborts hidden polling|
|148|/workspace|lib/jarvisChatUi.test.ts|Web chat continuity shows where a created reminder will appear even when its output was redacted|
|149|/workspace|lib/jarvisChatUi.test.ts|Web chat continuity reconciles local turns with stored rows and updates reminder delivery at the same sequence|
|150|/workspace|lib/jarvisChatUi.test.ts|Web chat continuity opens a separate verification queue with the operation outcome and guidance|
|151|/workspace|lib/jarvisChatUi.test.ts|Web chat continuity lets the user find an older session and load the first message from a long history|
|152|/workspace|lib/jarvisChatUi.test.ts|Web chat continuity restores the selected session and draft, scopes stopping to the visible session and drops state on logout|
|153|/workspace|lib/jarvisChatUi.test.ts|Web chat continuity previews each attachment, blocks oversized requests, and keeps the draft after a definite rejection|
|154|/workspace|lib/jarvisChatUi.test.ts|Web chat continuity shows saved attachment access when opening history again|
|155|/workspace|lib/jarvisInnerLifeUi.test.ts|shows owner state as text and updates the card after a single manual wake|
|156|/workspace|lib/jarvisInnerLifeUi.test.ts|allows the first wake with no prior state and retains the empty view on failure|
|157|/workspace|lib/jarvisInnerLifeUi.test.ts|rejects malformed state before the card formats timestamps|
|158|/workspace|lib/preferencesApi.test.ts|Phase 5 SSE decodes incremental voice frames with mixed line endings and UTF-8 splits|
|159|/workspace|lib/preferencesApi.test.ts|Phase 5 SSE cancels the voice reader and stops delivery during a multi-frame chunk|
|160|/workspace|lib/preferencesApi.test.ts|Phase 5 SSE reads a split snapshot, a live event and a heartbeat, then aborts a pending read|
|161|/workspace|lib/preferencesApi.test.ts|Phase 5 JSON requests loads and saves versioned settings and returns push receipts with console auth|
|162|/workspace|lib/preferencesApi.test.ts|Phase 5 JSON requests reports HTTP errors and dispatches unauthorized only while current (aborted=false)|
|163|/workspace|lib/preferencesApi.test.ts|Phase 5 JSON requests reports HTTP errors and dispatches unauthorized only while current (aborted=true)|
|164|/workspace|lib/preferencesApi.test.ts|JarvisVoiceBar offers transcript voice turns over HTTP and interrupts an active stream|
|165|/workspace|lib/preferencesApi.test.ts|JarvisVoiceBar uploads an Opus clip on release and stops the microphone track|
|166|/workspace|lib/preferencesApi.test.ts|JarvisVoiceBar plays TTS in order and clears buffered audio when interrupted after the stream ends|
|167|/workspace|lib/preferencesApi.test.ts|JarvisSettingsPanel edits quiet hours and toggles, saves with the loaded version and sends a test push|
|168|/workspace|lib/preferencesApi.test.ts|JarvisSettingsPanel keeps edits visible on a conflict and reloads the current version for a retry|
|169|/plugins|lib/preferencesApi.test.ts|updates the conversation and the drawer from voice and live events|
|170|/devices|lib/deviceControlApi.test.ts|Phase 6B device API authenticates 'GET' '/api/jarvis/devices/releases/latest' and reads its response|
|171|/devices|lib/deviceControlApi.test.ts|Phase 6B device API authenticates 'POST' '/api/jarvis/devices/update' and reads its response|
|172|/devices|lib/deviceControlApi.test.ts|Phase 6B device API authenticates 'GET' '/api/jarvis/devices/updates?limit=4' and reads its response|
|173|/tasks|lib/deviceControlApi.test.ts|Phase 6B device API authenticates 'GET' '/api/jarvis/devices/tasks?limit=7' and reads its response|
|174|/tasks|lib/deviceControlApi.test.ts|Phase 6B device API authenticates 'POST' '/api/jarvis/devices/tasks' and reads its response|
|175|/devices|lib/deviceControlApi.test.ts|Phase 6B device API authenticates 'POST' '/api/jarvis/devices/nas%2F%E5%AE%A2%E…' and reads its response|
|176|/devices|lib/deviceControlApi.test.ts|Phase 6B device API preserves HTTP error details for 'GET' '/api/jarvis/devices/releases/latest'|
|177|/devices|lib/deviceControlApi.test.ts|Phase 6B device API preserves HTTP error details for 'POST' '/api/jarvis/devices/update'|
|178|/devices|lib/deviceControlApi.test.ts|Phase 6B device API preserves HTTP error details for 'GET' '/api/jarvis/devices/updates?limit=4'|
|179|/tasks|lib/deviceControlApi.test.ts|Phase 6B device API preserves HTTP error details for 'GET' '/api/jarvis/devices/tasks?limit=7'|
|180|/tasks|lib/deviceControlApi.test.ts|Phase 6B device API preserves HTTP error details for 'POST' '/api/jarvis/devices/tasks'|
|181|/devices|lib/deviceControlApi.test.ts|Phase 6B device API preserves HTTP error details for 'POST' '/api/jarvis/devices/nas%2F%E5%AE%A2%E…'|
|182|/devices|lib/deviceControlApi.test.ts|Phase 6B device API uses cookie credentials without a token or an omitted limit|
|183|/devices|lib/deviceControlApi.test.ts|Phase 6B device API reports unauthorized responses even when the response has no JSON body|
|184|/devices|lib/deviceControlApi.test.ts|Phase 6B device API marks any version mismatch when a release is available|
|185|/devices|lib/deviceControlApi.test.ts|Shiloh device panel shows online and offline devices and confirms the batch update before dispatch|
|186|/devices|lib/deviceControlApi.test.ts|Shiloh device panel requires a fresh confirmation if the selected device goes offline|
|187|/devices|lib/deviceControlApi.test.ts|Shiloh device panel shows when no release is hosted and omits upgrade actions|
|188|/devices|lib/deviceControlApi.test.ts|Shiloh device panel shows when a confirmed upgrade request fails to reach a device|
|189|/tasks|lib/deviceControlApi.test.ts|Shiloh device panel submits a task to an online device and reloads task history with escaped results|
|190|/devices|lib/deviceControlApi.test.ts|Shiloh device panel links device overrides and the inherited default persona to the bindings page|
|191|/devices|lib/deviceControlApi.test.ts|Shiloh device panel sends a test bubble to an online device and emits revocation for an offline device|
|192|/devices|lib/deviceControlApi.test.ts|Shiloh device panel pairs a new device and shows its one-time code|
|193|/devices|lib/deviceControlApi.test.ts|Shiloh device panel keeps both device and chat templates free of the raw HTML directive|
|194|/workspace|lib/jarvisPhase7Ui.test.ts|fetchMountedExtensions loads the catalog with console auth and parses the manifests|
|195|/workspace|lib/jarvisPhase7Ui.test.ts|fetchMountedExtensions reports HTTP errors through the console API error type|
|196|/workspace|lib/jarvisPhase7Ui.test.ts|fetchMountedExtensions rejects a response with a malformed extension list|
|197|/plugins|lib/jarvisPhase7Ui.test.ts|QQ kernel settings renders the routing controls and saves the exact edited QQ kernel and group overrides|
|198|/plugins|lib/jarvisPhase7Ui.test.ts|QQ kernel settings renders and saves settings while the catalog loads and falls back to an empty list on 404|
|199|/plugins|lib/jarvisPhase7Ui.test.ts|QQ kernel settings starts with QQ defaults on a legacy snapshot and saves them after a QQ edit|
|200|/workspace|lib/jarvisPhase7Ui.test.ts|preserves session bindings when saving section personas|
|201|/plugins|lib/jarvisPhase7Ui.test.ts|preserves session bindings when saving section qq|
|202|/workspace|lib/jarvisPhase7Ui.test.ts|preserves session bindings when saving section mcp|
|203|/workspace|lib/jarvisPhase7Ui.test.ts|preserves session bindings when saving section runtime|
|204|/workspace|lib/jarvisPhase7Ui.test.ts|preserves session bindings when saving section all|
|205|/workspace|lib/jarvisPhase7Ui.test.ts|shares one read and serializes saves across mounted settings panels without dropping draft edits|
|206|/devices|lib/jarvisPhase7Ui.test.ts|edits a session binding and suggests paired device IDs while accepting a custom ID|
|207|/workspace|lib/jarvisPhase7Ui.test.ts|keeps edits when switching categories in the runtime form|
|208|/workspace|lib/jarvisPhase7Ui.test.ts|keeps the edited frontend sources free of raw HTML directives|
|209|/workspace|lib/jarvisPhase8Ui.test.ts|Phase 8 API encodes all memory filters, forwards the abort signal and omits an empty query string|
|210|/workspace|lib/jarvisPhase8Ui.test.ts|Phase 8 API updates a memory by encoded ID with a JSON body|
|211|/workspace|lib/jarvisPhase8Ui.test.ts|Phase 8 API deletes a memory by encoded ID without a body|
|212|/workspace|lib/jarvisPhase8Ui.test.ts|Phase 8 API posts consolidation options or an empty JSON object|
|213|/workspace|lib/jarvisPhase8Ui.test.ts|Phase 8 API gets the MCP server list with the supplied abort signal|
|214|/workspace|lib/jarvisPhase8Ui.test.ts|Phase 8 API posts a probe by encoded MCP server name|
|215|/workspace|lib/jarvisPhase8Ui.test.ts|keeps ../components/JarvisSettingsPanel.vue free of raw HTML directives and legacy names|
|216|/workspace|lib/jarvisPhase8Ui.test.ts|keeps ../components/JarvisVoiceBar.vue free of raw HTML directives and legacy names|
|217|/devices|lib/jarvisPhase8Ui.test.ts|keeps ../components/ShilohDevicePanel.vue free of raw HTML directives and legacy names|
|218|/workspace|lib/jarvisPhase8Ui.test.ts|keeps ../components/ShilohMemoryPanel.vue free of raw HTML directives and legacy names|
|219|/workspace|lib/jarvisPhase8Ui.test.ts|keeps ./jarvisApi.ts free of raw HTML directives and legacy names|
|220|/workspace|lib/jarvisPhase8Ui.test.ts|keeps ./preferencesApi.ts free of raw HTML directives and legacy names|
|221|/workspace|lib/jarvisPhase8Ui.test.ts|keeps ../pages/ConsoleFeaturePage.vue free of raw HTML directives and legacy names|
|222|/workspace|lib/jarvisPhase8Ui.test.ts|keeps ../pages/JarvisChatPage.vue free of raw HTML directives and legacy names|
|223|/plugins|lib/jarvisPhase8Ui.test.ts|keeps ../pages/ShilohChannelsPage.vue free of raw HTML directives and legacy names|
|224|/devices|lib/jarvisPhase8Ui.test.ts|keeps ../pages/ShilohDevicesPage.vue free of raw HTML directives and legacy names|
|225|/workspace|lib/jarvisPhase8Ui.test.ts|keeps ../pages/ShilohMemoryPage.vue free of raw HTML directives and legacy names|
|226|/models|lib/jarvisPhase8Ui.test.ts|keeps ../pages/ShilohModelsPage.vue free of raw HTML directives and legacy names|
|227|/workspace|lib/jarvisPhase8Ui.test.ts|keeps ../pages/ShilohPersonasPage.vue free of raw HTML directives and legacy names|
|228|/workspace|lib/jarvisPhase8Ui.test.ts|keeps ../pages/WorkspaceHub.vue free of raw HTML directives and legacy names|
|229|/workspace|lib/jarvisPhase8Ui.test.ts|opens the memory tab and reloads after editing, forgetting or consolidating a memory|
|230|/tasks|lib/jarvisPhase8Ui.test.ts|saves MCP settings and preserves existing consolidation and briefing fields without tuning controls|
|231|/workspace|lib/jarvisPhase8Ui.test.ts|sends an attachment with the fallback message when the draft is blank|
|232|/workspace|lib/jarvisPhase8Ui.test.ts|rebases a session persona switch on conflict and clears only that override on reset|
|233|/models|lib/jarvisPhase9Ui.test.ts|Phase 9 API sends GET requests with signals, a console token and the requested report limit|
|234|/workspace|lib/jarvisPhase9Ui.test.ts|Phase 9 API sends the mutation payloads as JSON and encodes both report and suggestion IDs|
|235|/workspace|lib/jarvisPhase9Ui.test.ts|Phase 9 API retains API errors and falls back to the HTTP status for non-JSON failures|
|236|/tasks|lib/jarvisPhase9Ui.test.ts|creates, runs, pauses, resumes and confirms cancellation of a tracked goal|
|237|/workspace|lib/jarvisPhase9Ui.test.ts|generates and switches reports, renders text literally, and resolves pending suggestions|
|238|/workspace|lib/jarvisPhase9Ui.test.ts|renders live governance and the newest 20 audit entries, then refreshes after saving rules|
|239|/workspace|lib/jarvisPhase9Ui.test.ts|Phase 9 settings preserves all live Phase 9 settings when a runtime setting is saved|
|240|/workspace|lib/jarvisPhase9Ui.test.ts|Phase 9 settings adds only the mounted 'governance' section to an older snapshot|
|241|/workspace|lib/jarvisPhase9Ui.test.ts|uses deep-link tabs and keeps other query parameters when the user switches tabs|
|242|/tasks|lib/jarvisPhase9Ui.test.ts|links the live goal budget and latest pending suggestions from the overview|
|243|/workspace|lib/jarvisPhase9Ui.test.ts|shows the count for 3 memories on the overview|
|244|/workspace|lib/jarvisPhase9Ui.test.ts|shows the count for 200 memories on the overview|
|245|/devices|lib/jarvisPhase9Ui.test.ts|requires explicit confirmation before sending a device revoke event|
|246|/workspace|lib/jarvisPhase9Ui.test.ts|keeps the all section focused on boundaries and blocks an invalid quiet interval|
|247|/plugins|lib/jarvisPhase9Ui.test.ts|generates a journal entry and renders the first-person text as plain text|
|248|/workspace|lib/jarvisPhase9Ui.test.ts|sends open-loop status changes and updates the row returned by the service|
|249|/plugins|lib/jarvisPhase9Ui.test.ts|adds, disables and confirms deletion of a vibe sample, and encodes list filters and delete IDs|
|250|/workspace|lib/jarvisPhase9Ui.test.ts|shows turn latency, cache and tool statistics alongside recent trace rows|
|251|/workspace|lib/jarvisPhase9Ui.test.ts|keeps ../components/JarvisSettingsPanel.vue free of raw HTML, native selects and legacy labels|
|252|/tasks|lib/jarvisPhase9Ui.test.ts|keeps ../components/ShilohGoalTrackerPanel.vue free of raw HTML, native selects and legacy labels|
|253|/plugins|lib/jarvisPhase9Ui.test.ts|keeps ../components/ShilohGroupGovernancePanel.vue free of raw HTML, native selects and legacy labels|
|254|/plugins|lib/jarvisPhase9Ui.test.ts|keeps ../components/ShilohJournalPanel.vue free of raw HTML, native selects and legacy labels|
|255|/workspace|lib/jarvisPhase9Ui.test.ts|keeps ../components/ShilohOpenLoopsPanel.vue free of raw HTML, native selects and legacy labels|
|256|/workspace|lib/jarvisPhase9Ui.test.ts|keeps ../components/ShilohReflectionPanel.vue free of raw HTML, native selects and legacy labels|
|257|/workspace|lib/jarvisPhase9Ui.test.ts|keeps ../components/ShilohTurnTracesPanel.vue free of raw HTML, native selects and legacy labels|
|258|/plugins|lib/jarvisPhase9Ui.test.ts|keeps ../components/ShilohVibeSamplesPanel.vue free of raw HTML, native selects and legacy labels|
|259|/workspace|lib/jarvisPhase9Ui.test.ts|keeps ./goalsApi.ts free of raw HTML, native selects and legacy labels|
|260|/workspace|lib/jarvisPhase9Ui.test.ts|keeps ../pages/AuthPage.vue free of raw HTML, native selects and legacy labels|
|261|/plugins|lib/jarvisPhase9Ui.test.ts|keeps ../pages/ShilohChannelsPage.vue free of raw HTML, native selects and legacy labels|
|262|/workspace|lib/jarvisPhase9Ui.test.ts|keeps ../pages/ShilohMemoryPage.vue free of raw HTML, native selects and legacy labels|
|263|/workspace|lib/jarvisPhase9Ui.test.ts|keeps ../pages/WorkspaceOverview.vue free of raw HTML, native selects and legacy labels|
|264|/plugins|lib/navigation.test.ts|standalone workspace navigation orders the direct pages under the two workspace groups|
|265|/workspace|lib/navigation.test.ts|standalone workspace navigation assigns active features to their domains|
|266|/workspace|lib/navigation.test.ts|standalone workspace navigation preserves the URL of every feature and keeps compatibility pages discoverable|
|267|/plugins|lib/navigation.test.ts|standalone workspace navigation retains the plugin-mode sections and links|
|268|/settings|lib/operations.test.ts|translates raw console errors and preserves existing descriptions|
|269|/settings|lib/operations.test.ts|operations request lifecycle aborts an unmounted page and ignores a slow response even when the transport resolves|
|270|/settings|lib/operations.test.ts|operations request lifecycle keeps the latest good result after refresh failure, and pauses polling while hidden|
|271|/settings|lib/operations.test.ts|account operations requires confirmation, enforces the API limit, and suppresses duplicate submissions while busy|
|272|/plugins|lib/packSchema.test.ts|Pack schema form renders and submits registered controls as typed values|
|273|/plugins|lib/packSchema.test.ts|Pack schema form validates required whitespace and omits optional empty values|
|274|/plugins|lib/packSchema.test.ts|Pack schema form rejects unsupported schema component|
|275|/plugins|lib/packSchema.test.ts|Pack schema form rejects unsupported schema attributes|
|276|/plugins|lib/packSchema.test.ts|Pack schema form rejects unsupported schema external URL|
|277|/plugins|lib/packSchema.test.ts|Pack schema form rejects unsupported schema prototype key|
|278|/plugins|lib/packSchema.test.ts|Pack schema form rejects unsupported schema duplicate keys|
|279|/plugins|lib/packSchema.test.ts|Pack schema form rejects unsupported schema non-string options|
|280|/plugins|lib/packSchema.test.ts|Pack schema form displays markup, URLs and expressions from the schema as text|
|281|/plugins|lib/packSchema.test.ts|loads the inventory and submits the selected Pack through the console API|
|282|/plugins|lib/policyPages.test.ts|migrated policy settings makes all dice fields reachable once, including advanced fields|
|283|/settings|lib/policyPages.test.ts|migrated policy settings makes all tracking fields reachable once, including advanced fields|
|284|/plugins|lib/policyPages.test.ts|migrated policy settings keeps newly added or renamed schema groups reachable|
|285|/workspace|lib/policyPages.test.ts|migrated policy settings preserves independent conversation and tracking drafts while a tracking save completes on another tab|
|286|/plugins|lib/policyPages.test.ts|migrated policy settings separates dice basics from reply templates and only loads basic settings when opened|
|287|/settings|lib/policyPages.test.ts|migrated policy settings aborts an unfinished policy read when leaving and unregisters its draft guard|
|288|/plugins|lib/policyValidation.test.ts|policy validation accepts cross-midnight ranges and rejects impossible clocks and duplicate group IDs|
|289|/settings|lib/policyValidation.test.ts|policy validation compares partial edits against the other bound without blocking unrelated saves|
|290|/plugins|lib/policyValidation.test.ts|policy validation validates the dice timezone and directory only when edited|
|291|/tasks|lib/repairPanel.test.ts|RepairPanel requests a configured target and sends the scoped grant only after separate confirmation|
|292|/tasks|lib/repairPanel.test.ts|RepairPanel disables stale approvals and requires a separate cancellation confirmation|
|293|/tasks|lib/repairPanel.test.ts|RepairPanel offers read-only reconciliation for unknown outcomes and loads one untrusted text page at a time|
|294|/workspace|lib/schemaPages.test.ts|configuration draft lifecycle renders readable task navigation labels in schema, persona and AI pages|
|295|/models|lib/schemaPages.test.ts|configuration draft lifecycle shows model selection guidance for each legacy provider group|
|296|/settings|lib/schemaPages.test.ts|configuration draft lifecycle retains an edit made while saving and only clears the submitted change|
|297|/settings|lib/schemaPages.test.ts|configuration draft lifecycle keeps drafts across task tabs and sends explicit credential replacement without other untouched values|
|298|/settings|lib/schemaPages.test.ts|configuration draft lifecycle cancelling the leave dialog does not reload or discard the draft|
|299|/settings|lib/schemaPages.test.ts|configuration draft lifecycle preserves the draft after a conflict and allows rebasing onto a refreshed revision|
|300|/plugins|lib/schemaPages.test.ts|HTTP creation actions adds channels, personas and schema rows without randomUUID|
|301|/workspace|lib/schemaPages.test.ts|conversation settings keeps edits across purpose tabs and saves a Select choice without touching credentials|
|302|/settings|lib/schemaState.test.ts|schema edit contracts starts credentials in keep mode without importing a server value into the draft|
|303|/settings|lib/schemaState.test.ts|schema edit contracts rejects unknown components and enforces numeric bounds and schema step increments|
|304|/settings|lib/schemaState.test.ts|schema edit contracts accepts configured Select options and rejects an unsupported selection|
|305|/settings|lib/schemaState.test.ts|schema edit contracts validates required nested mood fields and probabilities|
|306|/workspace|lib/schemaState.test.ts|AI credential and URL contracts keeps the stable server identity on reorder while never submitting its masked credential as a replacement|
|307|/plugins|lib/schemaState.test.ts|AI credential and URL contracts previews chat, embedding and image edit URLs with their distinct completion rules|
|308|/plugins|lib/schemaState.test.ts|AI credential and URL contracts refreshes untouched channel fields while retaining local edits, deletions and new channels|
|309|/settings|lib/standaloneObserve.test.ts|standalone diagnostic response and ownership keeps old records unversioned and never infers a delivery receipt from operation completion|
|310|/settings|lib/standaloneObserve.test.ts|standalone diagnostic response and ownership treats a real unknown receipt as unknown even when the callback completed|
|311|/models|lib/standaloneObserve.test.ts|standalone diagnostic response and ownership uses the full current binding and opaque version token for navigation|
|312|/settings|lib/standaloneObserve.test.ts|standalone diagnostic response and ownership does not combine equal trace and binding IDs across accounts or binding versions|
|313|/settings|lib/standaloneObserve.test.ts|standalone diagnostic response and ownership rejects inconsistent selectors and incomplete current links before rendering|
|314|/plugins|lib/standaloneObserve.test.ts|standalone diagnostic response and ownership preserves unavailable journal state without manufacturing zero failures or healthy status|
|315|/settings|lib/standaloneObserve.test.ts|standalone diagnostic response and ownership accepts the actual saving window without presenting it as a loaded configuration|
|316|/settings|lib/standaloneObserve.test.ts|standalone diagnostic response and ownership rejects duplicate records, invalid configuration state and unbounded responses|
|317|/settings|lib/standaloneObserve.test.ts|standalone observation page displays measured and estimated context use, phase latency and priced-sample coverage|
|318|/settings|lib/standaloneObserve.test.ts|standalone observation page looks up an exact query reference beyond the default list without claiming a complete history|
|319|/settings|lib/standaloneObserve.test.ts|standalone observation page cancels replaced queries, clears old details and ignores late responses|
|320|/settings|lib/standaloneObserve.test.ts|standalone observation page invalidates an in-flight lookup when authorization is no longer current|
|321|/settings|lib/standaloneObserve.test.ts|standalone observation page discards old process results and cancels the active request on unmount|
|322|/settings|lib/standaloneObserve.test.ts|standalone observation page loads one independent summary without rendering legacy 48-hour statistics|
|323|/settings|lib/standaloneObserve.test.ts|standalone observation page filters the returned records by complete account and real outcome|
|324|/workspace|lib/standaloneObserve.test.ts|standalone observation page opens an exact current conversation and isolates same-trace records from another account|
|325|/plugins|lib/standaloneObserve.test.ts|standalone observation page preserves journal order for random IDs recorded in the same millisecond|
|326|/settings|lib/standaloneObserve.test.ts|standalone observation page hides stale deep links and never equates missing host permissions with healthy logging|
|327|/workspace|lib/standaloneObserve.test.ts|standalone observation page keeps observation read-only after retirement and retains authorization and workspace-error checks|
|328|/settings|lib/standaloneObserve.test.ts|standalone observation page waits for host mode instead of sending a legacy request to a standalone response|
|329|/plugins|lib/standaloneObserve.test.ts|standalone observation page retains the existing plugin observation response and page|
|330|/workspace|lib/standalonePersistencePages.test.ts|standalone persistence page requests rechecks the generation at the workspace acceptance point after the loader settles|
|331|/workspace|lib/standalonePersistencePages.test.ts|standalone persistence page requests rejects a sole old workspace read when a new epoch and unknown save have already been accepted|
|332|/workspace|lib/standalonePersistencePages.test.ts|standalone persistence page requests ignores an out-of-order workspace and old config-state after an unknown save in a newer process|
|333|/settings|lib/standalonePersistencePages.test.ts|standalone persistence page requests probes status before showing the shell and freezes a retired process after page reload|
|334|/settings|lib/standalonePersistencePages.test.ts|standalone persistence page requests keeps the legacy shell usable when the status endpoint returns 404|
|335|/settings|lib/standalonePersistencePages.test.ts|standalone persistence page requests freezes configuration reads rejected by a retired standalone epoch|
|336|/settings|lib/standalonePersistencePages.test.ts|standalone persistence page requests uses the committed schema view, freezes globally and discards a late old read without another GET|
|337|/settings|lib/standalonePersistencePages.test.ts|standalone persistence page requests keeps a draft and blocks retries after an unknown committed outcome|
|338|/models|lib/standalonePersistencePages.test.ts|standalone persistence page requests renders a single environment-reference model and sends no raw key or legacy provider fields|
|339|/models|lib/standalonePersistencePages.test.ts|standalone persistence page requests accepts a direct key and changed URL after a 429 on the old model, then clears the secret|
|340|/plugins|lib/standalonePersistencePages.test.ts|standalone persistence page requests retains saved key references when adding, weighting and removing channels|
|341|/settings|lib/standalonePersistencePages.test.ts|standalone persistence page requests creates a vector service with explicit consent and preserves the search draft|
|342|/tasks|lib/standalonePersistencePages.test.ts|standalone persistence page requests shows task-specific advice on every Core model slot, including inherited development|
|343|/models|lib/standalonePersistencePages.test.ts|standalone persistence page requests preserves another model slot draft and reloads only after a true new process|
|344|/tasks|lib/standalonePersistencePages.test.ts|standalone persistence page requests shows the effective development model and saves its routing choice (configured=false)|
|345|/tasks|lib/standalonePersistencePages.test.ts|standalone persistence page requests shows the effective development model and saves its routing choice (configured=true)|
|346|/settings|lib/standalonePersistencePages.test.ts|standalone persistence page requests saves templates alone without legacy accounts or binding payloads|
|347|/settings|lib/standalonePersistencePages.test.ts|standalone persistence page requests shows complete target ownership and saves only explicit existing agent assignments|
|348|/settings|lib/standalonePipeline.test.ts|Core pipeline response projects metadata only and does not manufacture inbox timestamps or attempts|
|349|/workspace|lib/standalonePipeline.test.ts|Core pipeline response rejects partial or conflicting account identities and unknown mode/version|
|350|/plugins|lib/standalonePipeline.test.ts|Core pipeline response uses only each mode’s states while preserving the old plugin fields and retention|
|351|/workspace|lib/standalonePipeline.test.ts|loads all states first, renders complete private identity and clears stale details when filtering|
|352|/tasks|lib/taskCenterUi.test.ts|renders execution evidence and refreshes after a read-only reconciliation request|
|353|/tasks|lib/taskCenterUi.test.ts|renders authorized content as text and clears it when revoking access|
|354|/tasks|lib/taskCenterUi.test.ts|enables resume only for verified local Codex with an active model grant|
|355|/tasks|lib/taskCenterUi.test.ts|discovers local sessions with an unparameterized action and leaves archived tasks visible|
|356|/tasks|lib/taskCenterUi.test.ts|requires explicit external model confirmation before opening the approval dialog|
|357|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract keeps all source versions and distinct identities despite shared persona names|
|358|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract allows an empty agent list while preserving the existing QQ host connections|
|359|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects missing read-set member|
|360|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects missing restart guarantee|
|361|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects missing atomic transaction guarantee|
|362|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects unknown template reference|
|363|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects duplicate agent identity|
|364|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects duplicate named template display names|
|365|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects duplicate connection identity|
|366|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects duplicate QQ account on another connection|
|367|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects empty connection directory|
|368|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects numeric account identity|
|369|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects leading-zero account alias|
|370|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects foreign account namespace|
|371|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects unknown transport|
|372|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects existing URL exposed in safe catalog|
|373|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects empty epoch|
|374|/models|lib/workspaceChangeModel.test.ts|configuration catalog contract rejects oversized revision|
|375|/models|lib/workspaceChangeModel.test.ts|configuration preview contract preserves the server candidate, complete source, field diffs and permission explanation|
|376|/models|lib/workspaceChangeModel.test.ts|configuration preview contract accepts a new person and template with no invented connection or authorization|
|377|/models|lib/workspaceChangeModel.test.ts|configuration preview contract accepts a complete captured host projection and permissions only for new conversations|
|378|/models|lib/workspaceChangeModel.test.ts|configuration preview contract accepts agent creation with all pre-existing affected conversations and no new permissions|
|379|/models|lib/workspaceChangeModel.test.ts|configuration preview contract keeps more than sixty-four existing conversations in the captured host impact|
|380|/models|lib/workspaceChangeModel.test.ts|configuration preview contract supports a disabled private source only when it grants no tools|
|381|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects missing server candidate|
|382|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects missing candidate digest|
|383|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects incomplete read-set|
|384|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects non-restart preview|
|385|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects invalid expiry|
|386|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects empty diff|
|387|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects duplicate changed field|
|388|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects unknown change operation|
|389|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects raw YAML file name|
|390|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects undefined after projection|
|391|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects nonfinite diff value|
|392|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects oversized diff|
|393|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects unknown affected person|
|394|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects unknown affected connection|
|395|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects account inconsistent with connection|
|396|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects ambiguous bare group permission|
|397|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects permission for another account in the same group|
|398|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects duplicate permission explanation|
|399|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects duplicate conversation source|
|400|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects private mode for a group|
|401|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects unknown permission mode|
|402|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects duplicate declared tool|
|403|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects more than ten thousand captured conversations|
|404|/models|lib/workspaceChangeModel.test.ts|configuration preview contract rejects private-disabled permissions that still advertise a tool|
|405|/models|lib/workspaceChangeModel.test.ts|configuration commit receipt contract retains the transaction receipt and safe catalog without claiming hot activation|
|406|/models|lib/workspaceChangeModel.test.ts|configuration commit receipt contract rejects missing transaction|
|407|/models|lib/workspaceChangeModel.test.ts|configuration commit receipt contract rejects missing catalog source version|
|408|/models|lib/workspaceChangeModel.test.ts|configuration commit receipt contract rejects different projected revision|
|409|/models|lib/workspaceChangeModel.test.ts|configuration commit receipt contract rejects different projected epoch|
|410|/models|lib/workspaceChangeModel.test.ts|configuration commit receipt contract rejects missing restart|
|411|/models|lib/workspaceChangeModel.test.ts|configuration commit receipt contract rejects fractional change count|
|412|/models|lib/workspaceChangeModel.test.ts|configuration commit receipt contract rejects no-change new topology commit|
|413|/models|lib/workspaceChangeModel.test.ts|configuration commit receipt contract rejects raw source bytes|
|414|/workspace|lib/workspaceChanges.test.ts|configuration change session reads and candidates keeps a catalog 503 as failure and sends no preview from missing data|
|415|/workspace|lib/workspaceChanges.test.ts|configuration change session reads and candidates submits only the server candidate and every read-set member, then waits for restart|
|416|/workspace|lib/workspaceChanges.test.ts|configuration change session reads and candidates does not submit a candidate after it becomes expired|
|417|/workspace|lib/workspaceChanges.test.ts|configuration change session reads and candidates does not submit a candidate after it becomes draft edited|
|418|/workspace|lib/workspaceChanges.test.ts|configuration change session reads and candidates does not submit a candidate after it becomes generation changed|
|419|/workspace|lib/workspaceChanges.test.ts|configuration change session reads and candidates does not submit a candidate after it becomes read-set changed|
|420|/workspace|lib/workspaceChanges.test.ts|configuration change session reads and candidates requires reloading the catalog before previewing after a process-generation change|
|421|/workspace|lib/workspaceChanges.test.ts|configuration change session reads and candidates discards a late preview after editing and preserves the later accepted candidate|
|422|/workspace|lib/workspaceChanges.test.ts|configuration change session reads and candidates rejects a preview returned from a different read-set despite matching process and revision|
|423|/workspace|lib/workspaceChanges.test.ts|configuration change session reads and candidates checks actual preview and commit authorization before starting each request|
|424|/workspace|lib/workspaceChanges.test.ts|configuration change session transaction outcomes allows a new explicit preview after a confirmed precommit candidate_stale without resending|
|425|/workspace|lib/workspaceChanges.test.ts|configuration change session transaction outcomes locks unclassified conflict against repeat commit, refresh and ordinary same-process state|
|426|/workspace|lib/workspaceChanges.test.ts|configuration change session transaction outcomes locks network loss against repeat commit, refresh and ordinary same-process state|
|427|/workspace|lib/workspaceChanges.test.ts|configuration change session transaction outcomes locks published outcome unknown against repeat commit, refresh and ordinary same-process state|
|428|/workspace|lib/workspaceChanges.test.ts|configuration change session transaction outcomes locks recovery-required and gives an offline recovery instruction instead of retry|
|429|/workspace|lib/workspaceChanges.test.ts|configuration change session transaction outcomes requires a clean new process and a freshly checked catalog before allowing a new operation|
|430|/workspace|lib/workspaceChanges.test.ts|configuration change session transaction outcomes keeps the lock if the reloaded catalog still describes the old process|
|431|/workspace|lib/workspaceChanges.test.ts|configuration change session cancellation and disposal cancels an unaccepted catalog read and ignores its late response|
|432|/workspace|lib/workspaceChanges.test.ts|configuration change session cancellation and disposal cancels an uncommitted preview on close without issuing any commit|
|433|/workspace|lib/workspaceChanges.test.ts|configuration change session cancellation and disposal does not abort pending writes or erase their unknown outcome when reads are cancelled|
|434|/workspace|lib/workspaceChanges.test.ts|configuration change session cancellation and disposal retains the global unknown write lock after the local UI is disposed|
|435|/plugins|lib/workspaceComponents.test.ts|makes an offline QQ sign-in visible on the overview and updates when OneBot connects|
|436|/workspace|lib/workspaceComponents.test.ts|keeps a pending phone confirmation until the user requests a new QR code and allows retry|
|437|/plugins|lib/workspaceComponents.test.ts|keeps pending QQ sign-in read-only without refresh permission|
|438|/tasks|lib/workspaceComponents.test.ts|shows live devices, L2 approvals, vector index status and the resolved persona matrix|
|439|/workspace|lib/workspaceComponents.test.ts|keeps workspace data visible when Jarvis summary requests fail|
|440|/plugins|lib/workspaceComponents.test.ts|robot workspace components searches connections by conversation name and retains the full selector for equal group IDs|
|441|/plugins|lib/workspaceComponents.test.ts|robot workspace components renders separate people sharing one template without inventing online or activity state|
|442|/plugins|lib/workspaceComponents.test.ts|robot workspace components distinguishes same-name people and preserves connection identity on the overview|
|443|/plugins|lib/workspaceComponents.test.ts|robot workspace components keeps opened editors mounted and inert after retirement so drafts survive|
|444|/plugins|lib/workspaceComponents.test.ts|robot workspace components rejects a stale deep link without selecting another account that shares the same group|
|445|/plugins|lib/workspaceComponents.test.ts|robot workspace components shows the interest update, source and unconfirmed share in the actions tab|
|446|/plugins|lib/workspaceComponents.test.ts|robot workspace components returns from shared resources to the same robot and rejects stale or foreign selectors|
|447|/plugins|lib/workspaceComponents.test.ts|robot workspace components opens the linked robot persona instead of the first template in the library|
|448|/plugins|lib/workspaceComponents.test.ts|robot workspace components links dice and games to channels and preserves their compatibility overview|
|449|/plugins|lib/workspaceComponents.test.ts|robot workspace components keeps the robot list and active system features|
|450|/plugins|lib/workspaceComponents.test.ts|robot workspace components follows flat navigation, applies the chat layout and finds active modules and excludes retired pages|
|451|/plugins|lib/workspaceComponents.test.ts|robot workspace components dismisses the mobile menu when the already open page is selected|
|452|/plugins|lib/workspaceComponents.test.ts|robot workspace components logs out and clears workspace after changing password|
|453|/models|lib/workspaceModel.test.ts|workspace response model keeps agents sharing a template and equal group IDs on separate accounts distinct|
|454|/models|lib/workspaceModel.test.ts|workspace response model preserves exact authorized scopes without sharing permission across accounts or agents|
|455|/models|lib/workspaceModel.test.ts|workspace response model rejects conversation capability authorization with missing|
|456|/models|lib/workspaceModel.test.ts|workspace response model rejects conversation capability authorization with not an array|
|457|/models|lib/workspaceModel.test.ts|workspace response model rejects conversation capability authorization with bare group ID|
|458|/models|lib/workspaceModel.test.ts|workspace response model rejects conversation capability authorization with unknown account|
|459|/models|lib/workspaceModel.test.ts|workspace response model rejects conversation capability authorization with unknown agent|
|460|/models|lib/workspaceModel.test.ts|workspace response model rejects conversation capability authorization with non-string entry|
|461|/models|lib/workspaceModel.test.ts|workspace response model rejects conversation capability authorization with duplicate scope|
|462|/models|lib/workspaceModel.test.ts|workspace response model round-trips the exact scope and binding token through a deep link|
|463|/models|lib/workspaceModel.test.ts|workspace response model keeps robot navigation independent of a shared template and encodes the agent ID|
|464|/models|lib/workspaceModel.test.ts|workspace response model rejects an incomplete deep link with missing token|
|465|/models|lib/workspaceModel.test.ts|workspace response model rejects an incomplete deep link with missing scope|
|466|/models|lib/workspaceModel.test.ts|workspace response model rejects an incomplete deep link with array scope|
|467|/models|lib/workspaceModel.test.ts|workspace response model rejects an incomplete deep link with array token|
|468|/models|lib/workspaceModel.test.ts|workspace response model rejects an incomplete deep link with null token|
|469|/models|lib/workspaceModel.test.ts|workspace response model rejects expired and cross-agent deep links without picking a matching group|
|470|/models|lib/workspaceModel.test.ts|workspace response model rejects a token from before a binding revision change even when the scope is unchanged|
|471|/models|lib/workspaceModel.test.ts|workspace response model rejects binding ownership, persona and connection identity mismatches|
|472|/models|lib/workspaceModel.test.ts|workspace response model rejects a scope with inconsistent identity component 0|
|473|/models|lib/workspaceModel.test.ts|workspace response model rejects a scope with inconsistent identity component 1|
|474|/models|lib/workspaceModel.test.ts|workspace response model rejects a scope with inconsistent identity component 2|
|475|/models|lib/workspaceModel.test.ts|workspace response model rejects a scope with inconsistent identity component 3|
|476|/models|lib/workspaceModel.test.ts|workspace response model rejects a scope with inconsistent identity component 4|
|477|/models|lib/workspaceModel.test.ts|workspace response model rejects a scope with inconsistent identity component 5|
|478|/models|lib/workspaceModel.test.ts|workspace response model rejects duplicate agent IDs, connection IDs and complete conversation scopes|
|479|/models|lib/workspaceModel.test.ts|workspace response model rejects a capability missing operation|
|480|/models|lib/workspaceModel.test.ts|workspace response model rejects a capability missing scope|
|481|/models|lib/workspaceModel.test.ts|workspace response model rejects a capability missing status|
|482|/models|lib/workspaceModel.test.ts|workspace response model rejects a capability missing reason|
|483|/models|lib/workspaceModel.test.ts|workspace response model rejects a capability missing effect|
|484|/models|lib/workspaceModel.test.ts|workspace response model rejects a config state missing processEpoch|
|485|/models|lib/workspaceModel.test.ts|workspace response model rejects a config state missing loadedRevision|
|486|/models|lib/workspaceModel.test.ts|workspace response model rejects a config state missing storedRevision|
|487|/models|lib/workspaceModel.test.ts|workspace response model rejects a config state missing requiresRestart|
|488|/models|lib/workspaceModel.test.ts|workspace response model rejects a config state missing phase|
|489|/models|lib/workspaceModel.test.ts|workspace response model preserves the capability status available|
|490|/models|lib/workspaceModel.test.ts|workspace response model preserves the capability status forbidden|
|491|/models|lib/workspaceModel.test.ts|workspace response model preserves the capability status unavailable|
|492|/models|lib/workspaceModel.test.ts|workspace response model preserves the capability status restart-required|
|493|/models|lib/workspaceModel.test.ts|workspace response model rejects an invalid capability status enabled|
|494|/models|lib/workspaceModel.test.ts|workspace response model rejects an invalid capability status|
|495|/models|lib/workspaceModel.test.ts|workspace response model rejects an invalid capability status null|
|496|/models|lib/workspaceModel.test.ts|workspace response model rejects an invalid capability status true|
|497|/models|lib/workspaceModel.test.ts|workspace response model rejects missing or inconsistent capability and process configuration state|
|498|/workspace|lib/workspaceOnboarding.test.ts|workspace configuration onboarding saves reply rules directly from the DingTalk connection card|
|499|/workspace|lib/workspaceOnboarding.test.ts|workspace configuration onboarding adds a second account to the same person with explicit sources and submits only the server candidate|
|500|/workspace|lib/workspaceOnboarding.test.ts|workspace configuration onboarding creates a person with existing template as one candidate|
|501|/workspace|lib/workspaceOnboarding.test.ts|workspace configuration onboarding creates a person with new template as one candidate|
|502|/workspace|lib/workspaceOnboarding.test.ts|workspace configuration onboarding discards the reviewed candidate when a draft changes and ignores a late preview after closing|
|503|/plugins|lib/workspaceOnboarding.test.ts|workspace configuration onboarding guards drawer close and navigation during a pending commit, then locks an unknown result|
|504|/workspace|lib/workspaceOnboarding.test.ts|workspace configuration onboarding presents candidate_stale with its correct retry boundary|
|505|/workspace|lib/workspaceOnboarding.test.ts|workspace configuration onboarding presents conflict with its correct retry boundary|
|506|/workspace|lib/workspaceOnboarding.test.ts|workspace configuration onboarding presents configuration_recovery_required with its correct retry boundary|
|507|/workspace|lib/workspaceOnboarding.test.ts|workspace configuration onboarding re-reads the catalog on a verified process reload while retaining the unfinished draft|
|508|/plugins|lib/workspaceOnboarding.test.ts|workspace configuration onboarding requires read, preview and commit permissions for entry and preserves responsive drawer sizing|
|509|/workspace|lib/workspaceOnboarding.test.ts|workspace configuration onboarding shows unavailable catalog as failure rather than an empty creation form|
|510|/workspace|lib/workspaceStore.test.ts|workspace loading state uses legacy mode only for the first 404 response|
|511|/workspace|lib/workspaceStore.test.ts|workspace loading state does not downgrade a known standalone store after a later 404|
|512|/workspace|lib/workspaceStore.test.ts|workspace loading state does not silently swallow another 404 once legacy mode is already known|
|513|/workspace|lib/workspaceStore.test.ts|workspace loading state reports an initial forbidden without entering legacy mode|
|514|/workspace|lib/workspaceStore.test.ts|workspace loading state reports an initial unavailable without entering legacy mode|
|515|/workspace|lib/workspaceStore.test.ts|workspace loading state reports an initial network failure without entering legacy mode|
|516|/workspace|lib/workspaceStore.test.ts|workspace loading state keeps a clear error and the previous workspace on forbidden|
|517|/workspace|lib/workspaceStore.test.ts|workspace loading state keeps a clear error and the previous workspace on unavailable|
|518|/workspace|lib/workspaceStore.test.ts|workspace loading state keeps a clear error and the previous workspace on network failure|
|519|/workspace|lib/workspaceStore.test.ts|workspace loading state rejects an initial malformed empty object without entering legacy mode|
|520|/workspace|lib/workspaceStore.test.ts|workspace loading state rejects an initial malformed missing capability status without entering legacy mode|
|521|/workspace|lib/workspaceStore.test.ts|workspace loading state rejects an initial malformed missing config state without entering legacy mode|
|522|/workspace|lib/workspaceStore.test.ts|workspace loading state rejects an initial malformed inconsistent config state without entering legacy mode|
|523|/workspace|lib/workspaceStore.test.ts|workspace loading state rejects an initial malformed unknown authorized scope without entering legacy mode|
|524|/workspace|lib/workspaceStore.test.ts|workspace loading state rejects a malformed empty object without replacing the last good workspace|
|525|/workspace|lib/workspaceStore.test.ts|workspace loading state rejects a malformed missing capability status without replacing the last good workspace|
|526|/workspace|lib/workspaceStore.test.ts|workspace loading state rejects a malformed missing config state without replacing the last good workspace|
|527|/workspace|lib/workspaceStore.test.ts|workspace loading state rejects a malformed inconsistent config state without replacing the last good workspace|
|528|/workspace|lib/workspaceStore.test.ts|workspace loading state rejects a malformed unknown authorized scope without replacing the last good workspace|
|529|/workspace|lib/workspaceStore.test.ts|workspace loading state clears a previous error only after a valid workspace has loaded|
|530|/workspace|lib/workspaceStore.test.ts|workspace loading state forwards the abort signal to the injected loader|
|531|/workspace|lib/workspaceStore.test.ts|workspace loading state discards an older result after a newer load has supplied the workspace|
|532|/workspace|lib/workspaceStore.test.ts|workspace loading state discards an aborted result and a result arriving after reset|
|533|/plugins|lib/workspaceStore.test.ts|workspace capability selection allows only the authorized complete scope for equal group IDs on different accounts|
|534|/workspace|lib/workspaceStore.test.ts|workspace capability selection does not expose cached authorization as available after a failed refresh|
|535|/workspace|lib/workspaceStore.test.ts|workspace capability selection requires restart even for an authorized scope while execution is retired|
|536|/workspace|lib/workspaceStore.test.ts|workspace capability selection keeps installed read-only task observations available while execution is retired|
|537|/workspace|lib/workspaceStore.test.ts|workspace capability selection reports an unknown operation as unavailable instead of granting it|
