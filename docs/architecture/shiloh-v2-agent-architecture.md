# Hespera v2 Agent 架构图谱

独立 Core（`shiloh-core`）由 `standaloneAgent` 在启用控制台时装配 `standaloneJarvisRuntime`。Web Hub、QQ 和配对设备通过各自入口进入同一个 `AgentKernel`，共用统一存储、工具风险策略和审批账本。宿主先确认请求身份，再选定 `agentId`、信任域和会话范围。[运行时装配](../../src/bootstrap/standaloneJarvisRuntime.ts) · [运行规则](../../RULES.md) · [安全基线](../SECURITY_BASELINE.md)

## 运行时与信任域

| 模式 | 入口与数据范围 |
| --- | --- |
| `owner_direct` | 已认证 Web 主人入口、配置主人的 QQ 私聊、以主人身份认证的配对设备。存储层允许读取同 Agent 下的 `owner` 与 `public` 长期记忆，各工具可进一步收窄范围。 |
| `public_addressed` | QQ 非主人私聊及被 @、引用或唤醒词点名的群聊。`public` 只能读同 Agent 同范围的活跃记忆，跨范围读取还需由调用方显式放通可移植的 `public` 条目。 |
| `public_ambient` | 已启用轻量自然参与的 QQ 群，经本地预筛和模型预判进入的未点名回合，沿用 `public` 数据范围。 |

- `AgentKernel` 用单循环流式 ReAct 执行分类、召回、模型请求、工具执行和总结。`turnClassifier` 根据宿主信任域和点名标记分类，明确任务优先，工具仍按实际权限装配。[AgentKernel](../../src/modules/kernel/infrastructure/agentKernel.ts) · [turnClassifier](../../src/modules/kernel/domain/turnClassifier.ts)
- 同一基础人设与提示模式的静态 `system` 前缀可供上游 KV 缓存复用。会话摘要、长期记忆、人设扩展、本地当前时间和近期工具记录放在带首尾分隔符的本轮参考块，以独立 `user` 消息提供。历史用户消息带配置时区的时间戳，QQ 引用来自渠道提供的引文或本会话历史回查，引文经过凭据检查。[提示构造](../../src/modules/kernel/domain/turnClassifier.ts) · [消息装配](../../src/modules/kernel/infrastructure/agentKernel.ts)
- 同批工具全部为策略许可的 L0 只读工具时并发执行，再按调用顺序回填模型。工具默认限时 45 秒，可由工具覆盖。独立宿主的 OpenAI 兼容聊天请求限时 120 秒。上下文使用 80,000 字符预算，先移除较旧的会话历史，再压缩较旧的工具回执，保留当前请求和最近一次工具往返。达到 `maxToolRounds`（默认 6）时，内核在没有待审批阻塞的情况下尝试一次无工具总结。[回合循环](../../src/modules/kernel/infrastructure/agentKernel.ts) · [上下文压缩](../../src/modules/kernel/domain/modelContext.ts) · [模型提供方装配](../../src/bootstrap/standaloneJarvisRuntime.ts)
- L0 对应只读查询，L1 对应策略允许的安全写入，L2 须经主人确认并通过租约执行。承诺账本保存结算结果，内核再尝试将有界摘要写入原会话的内部工具记录。仅成功且入口请求续跑时开启后续回合，工具面限于获准的 L0 只读能力。只读工具超时记失败，可能有副作用的工具超时记 `unknown`。[审批与续跑](../../src/modules/kernel/infrastructure/agentKernel.ts) · [设备风险策略](../../src/modules/devices/domain/actionRiskPolicy.ts)
- 工具结果、审批摘要和工作记忆中的内部工具记录经过宿主凭据检查。模型回复先拼接再检查和净化，经 QQ、配对设备或 Web SSE 交付，以覆盖跨分片出现的凭据。最近工具与审批记录可回到模型参考块，内部工具记录从聊天历史分页中过滤。[出站检查](../../src/modules/kernel/domain/kernelOutput.ts) · [Web SSE](../../src/bootstrap/standaloneAgentConsoleJarvis.ts) · [设备对话](../../src/modules/devices/infrastructure/crossDeviceOrchestrator.ts)

## 统一 SQLite 存储（Schema v3）

| 层 | 表与读写约定 |
| --- | --- |
| 工作记忆 | `working_sessions` 保存滚动摘要及摘要进度，`working_messages` 保存按范围单调递增的消息序号、平台消息标识、附件和内部工具记录。整理游标用 `afterSeq` 正向分页，支持从摘要位置继续读取。 |
| 长期记忆 | `long_term_memories` 保存类型、归属、来源、向量和生命周期状态。Schema v3 建立并回填 `long_term_memories_fts`，使用 CJK bigram 与 ASCII 词项。纯关键词检索可走 FTS5，混合检索对获准条目合并 BM25 与余弦排名，按版本缓存解析后的向量。`minVectorSimilarity` 过滤低相似向量候选。带时间的检索默认更新最近访问时间，可用 `touchAccess: false` 关闭。`applyRetention` 按范围归档、清理过期条目并同步索引。 |
| 承诺与延迟任务 | `unified_commitments` 保存提醒、审批及延迟行动。两阶段租约先领取，再附派发证明进入 `executing`。领取后尚未开始的过期任务可重新领取，已开始但失去租约则进入 `unknown` 并冻结自动重放，等待核实结果。 |

同库还保存 `device_registry`（设备及重连凭据哈希）、`device_ota_updates`（更新状态）和 `cross_device_tasks`（委派任务与结果摘要）。范围由 `agentId`、信任域、会话类型和会话 ID 标识。[Schema 迁移](../../src/modules/storage/infrastructure/sqliteMigrations.ts) · [范围与检索规则](../../src/modules/storage/domain/unifiedStorageDomain.ts) · [长期记忆存储](../../src/modules/storage/infrastructure/sqliteLongTermMemoryStore.ts)

## 工具、扩展与设备

- `jarvisBuiltinTools` 装配时间、提醒、记忆、搜索和设备入口。配置向量服务后，`jarvis_memory_remember` 为主人确认保存的文本生成向量，`jarvis_memory_search` 对查询向量化并在当前信任域内返回可见命中。目标工具仅向主人开放，`shiloh_list_goals` 查看，`shiloh_track_goal` 创建，`shiloh_manage_goal` 更新、立即检查、暂停、恢复、完成或取消。[内置工具](../../src/modules/kernel/infrastructure/jarvisBuiltinTools.ts)
- `coreCapabilityCatalog` 提供 `core-web-reading`、`core-documents`、`core-knowledge`、`core-creative` 四个通用包，按已装配工具、授权范围和渠道策略启用。独立宿主的文档读取仍需来源渠道的文件端口，原生图片交付仍需当前渠道提供投递端口。[通用能力目录](../../src/modules/extensions/infrastructure/coreCapabilityCatalog.ts) · [宿主装配](../../src/bootstrap/standaloneAgent.ts)
- `qqVerticalCatalog` 登记七个 QQ 包，分别是 `qq-dice`、`qq-games`、`qq-media-relay`、`qq-torrent-magnet`、`qq-group-admin`、`qq-group-governance`、`qq-social-qzone`。`mcpKernelBridge` 按服务配置、信任域与风险级别投影已就绪的 `mcp_*` 工具。[QQ 扩展目录](../../src/modules/extensions/infrastructure/qqVerticalCatalog.ts) · [MCP 桥](../../src/modules/extensions/infrastructure/mcpKernelBridge.ts)
- `deviceNodeGateway` 认证设备并为主人投影能力，工具描述带设备名称、ID 与平台前缀。`crossDeviceOrchestrator` 处理设备对话和委派。委派回合设置 `delegationDepth: 1` 并移除 `jarvis_device_dispatch_task`，工具执行入口也拒绝嵌套委派。[设备网关](../../src/modules/devices/infrastructure/deviceNodeGateway.ts) · [跨设备编排](../../src/modules/devices/infrastructure/crossDeviceOrchestrator.ts)
- 当前可用工具数超过 24 且存在可延迟装配的工具时，`shiloh_discover_tools` 可按名称、用途、设备或服务查询本轮目录，每次最多启用 12 个候选，下一模型轮次生效。工具执行继续检查同一套权限与风险策略。[渐进式工具发现](../../src/modules/kernel/infrastructure/agentKernel.ts)

## QQ 参与与治理

`qqAgentKernelRouter` 路由私聊、群聊和主人审批命令。`qqParticipationPolicy` 先判断点名、按群开关、冷却和相关性。默认 `addressed_only` 可以记录群消息供后续回合使用，跳过旁听预判。仅 `lightweight_natural` 中通过本地预筛的未点名消息进入 `qqParticipationPreCheck`。宿主通过 `allowsText` 检查本条发言与同会话最近最多 8 条上下文，使用配置的聊天模型在 6 秒内返回参与判断，超时、错误、无可用模型或无效输出时静默结束。[QQ 路由](../../src/modules/qqChannel/infrastructure/qqAgentKernelRouter.ts) · [参与策略](../../src/modules/qqChannel/domain/qqParticipationPolicy.ts) · [模型预判](../../src/modules/qqChannel/infrastructure/qqParticipationPreCheck.ts)

`public_ambient` 可用 `shiloh_stay_silent` 或单独的 `[NO_REPLY]` 结束回合，跳过助手回复落盘和 QQ 投递。入站消息仍可保留为工作记忆。群治理独立由 `qqGroupGovernanceEngine` 按群消费入群和消息事件，管理验证超时及风控动作。[事件驱动群治理](../../src/modules/qqChannel/infrastructure/qqGroupGovernanceEngine.ts)

## 管家后台与可观测性

- **记忆整理**。`butlerMemoryConsolidator` 在会话空闲或未摘要积压达到门槛时分批整理。`provenance.authorId` 取自宿主记录的源消息，`subjectId` 从本批真实参与者中核验，公开域用户发言提取的人物事实和偏好绑定源作者。`purgeSubject` 按作者或主体清除匹配条目的正文、向量和索引，并记录清理水位。替代 `supersedesId` 时复核同范围活跃条目及版本。同类、同向量模型的余弦相似度达到 `0.92` 时去重，空闲时运行 `applyRetention`。[记忆整理器](../../src/modules/memory/infrastructure/butlerMemoryConsolidator.ts) · [遗忘与检索边界](../SECURITY_BASELINE.md)
- **目标追踪**。`butlerGoalTracker` 按每日预算及免打扰设置运行，使用目标标题和描述构造聚焦查询，有网页读取端口时读取合规公共 HTTPS 摘录。后台模型输出可带 `<think>` 和 fenced JSON。变化的发现可替代同范围的上一版记忆，目标标为 `completed` 后停止调度。[目标追踪器](../../src/modules/kernel/infrastructure/butlerGoalTracker.ts) · [后台模型解析](../../src/modules/kernel/infrastructure/butlerModelText.ts)
- **自省与简报**。`butlerReflectionService` 从持久化的承诺、跨设备任务和回合失败记录生成复盘及 `workflow_tip`，记忆整理建议需主人确认。`butlerBriefingService` 在尝试派发前保存晨报或晚间复盘时段，重启后沿用已占用时段。简报选取最近 24 小时最多三条不同的目标进展。[自省](../../src/modules/memory/infrastructure/butlerReflectionService.ts) · [简报](../../src/modules/events/infrastructure/butlerBriefingService.ts)
- **Turn Trace 与离线回归**。`turnTraceStore` 在实例数据目录原子保存最近 400 条 `kernel-turn-traces.json` 记录。召回只保留记忆 ID 与分数，审批只保留 ID，另记分类、工具状态、耗时、用量及经凭据检查的有界错误摘要。`npm run eval:v2` 使用构建后的后端、合成模型及工具端口跑离线回归，验证范围见状态页。[Turn Trace](../../src/modules/kernel/infrastructure/turnTraceStore.ts) · [离线评估](../../scripts/v2-agent-eval.mjs) · [项目进展](../project-status.md)

## v2 与历史兼容入口

| 状态 | 目录或入口 | 本处承接的工作 |
| --- | --- | --- |
| v2 | `src/bootstrap/standaloneJarvisRuntime.ts`、`src/bootstrap/standaloneAgentConsoleJarvis.ts`、`src/modules/kernel/**` | 宿主装配、Web 会话、模型回合、内置工具、目标与 Trace。 |
| v2 | `src/modules/storage/**`、`src/modules/memory/infrastructure/butler*.ts`、`src/modules/events/**` | 统一存储、记忆整理、自省、事件通知、管家简报。 |
| v2 | `src/modules/qqChannel/**`、`src/modules/extensions/**`、`src/modules/devices/**` | QQ 对话和治理、工具包与 MCP、配对设备和跨设备任务。 |
| v2 | `src/modules/voice/**`、`src/modules/smarthome/**` | 语音会话与 Home Assistant 桥接。 |
| 历史兼容 | `src/modules/simulation/**`，以及 `src/modules/memory/**/cognition*.ts`、`agentCognition.ts` | 仿真唤醒、自主角色和 Redis 认知链路，独立宿主默认随 `retireLegacyPersonaLoop` 退役。新回合和记忆整理放入 v2 内核与管家模块。 |
| 历史兼容 | `src/modules/conversation/**` 中的旧文字、smart/strict 入口及仿真回路 | 保留旧宿主的兼容调用。`replySanitizer` 等共用净化组件仍由 v2 使用。 |
| 已移除 | 旧后台 `group_control_tick` | 群事件和验证超时由 `qqGroupGovernanceEngine` 处理。 |
