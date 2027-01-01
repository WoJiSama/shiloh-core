# Hespera Core → 全设备个人管家（Jarvis）架构演进路线图

> **制定日期**：2026-12-03  
> **状态**：已对齐共识，启动 Phase 0  
> **适用仓库**：`shiloh-core`（`shiloh-plugin` 原地演进）

---

## 一、终局定位与核心架构共识

本项目将在当前仓库**原地演进**，从早期的「QQ 群聊多租户角色插件」重构为「**中心大脑 + 全设备可插拔扩展的个人管家（Jarvis）**」，同时保留Hespera鲜明、自然、有生活感的灵魂——但彻底消除“为了拟人而过度拟人”造成的硬编码、规则打架与体验怪异。

### 六项架构铁律

1. **原地演进，彻底告别双轨历史包袱**
   - 现有独立 Core 的安全边界、事务 SQLite 配置、跨 `await` 撤权校验、承诺租约与 `unknown` 防重放语义、加固版 MCP、混合语义检索全部保留作为核心底座。
   - 在逐项核清未迁移项后，封存并退出旧 Yunzai 插件兼容壳（394 个 JS 壳文件）、旧控制台、旧双轨记忆与 26 个冗余依赖；QQ 降级为众多普通消息通道适配器之一。
2. **双信任域隔离（Owner 私域优先 + Public 群聊沙箱）**
   - **Owner 私域**：你本人跨所有设备（Web/PWA、PC、手机、NAS、智能家居、授权私聊）享有连续记忆、低延迟流式响应与受策略保护的强执行权。
   - **Public 公域沙箱**：QQ 群、钉钉群等外部公开会话严格隔离 Owner 的私人记忆、个人文件与设备控制权，沿用现有严格沙箱边界。
3. **灵魂保留，核心解耦，正事让路原则**
   - **保留并精简重做的拟人灵魂**：鲜明自然的人格口语、连续的关系/情景记忆、公域群聊分寸感、事件驱动的主动关心/分享、轻量四轴情绪底色、作息节律、个人生活兴趣/QQ 空间互动、群文化/梗学习。
   - **硬性解耦规则**：情绪、作息、生活线、QQ 空间、学梗全部从 Core 内核拆出，成为独立可插拔的 **Persona Extension（人格扩展模块）**；彻底废除硬删词（`"首先/然后/抱歉/我是AI"`）、整段硬替换机械道歉、单字情绪扣分与“累了敷衍用户”逻辑。
   - **冲突裁决铁律**：**办正事、控设备、主人明确指令时，拟人状态自动让路零干扰**；闲聊、公域群聊与空闲主动时间才展现生活感、困意、情绪余温、群梗与空间互动。
4. **QQ 垂直玩法全面外置为扩展模块 / MCP**
   - 骰娘（COC/DND/海豹扩展/团录）、小游戏（海龟汤/赛马娘/三角洲）、多平台媒体搬运（B 站/抖音/小红书/YouTube/Pixiv）、BT/磁力、QQ 群管/空间/红包/送礼全部从 `src/core/` 契约与 `agentRuntime.ts` 剥离，变成可按需挂载的扩展包或 MCP Server。
   - `AgentKernel` 只关心 4 个平台无关抽象：**Channel（通道）+ Tool/Device（工具与设备）+ Memory（记忆）+ Scheduler/Commitment（调度与承诺）**。
5. **统一单循环原生流式 ReAct 内核**
   - Owner 私域与 Web/App 端默认**原生流式输出 + 原生工具调用**（1 次主模型直出，废除 7~10 次串行侧模型开销，废除逼模型“必须调 `simFinishTurn` 才能说话”的反直觉协议）。
   - 仅在公域群聊的「旁听/非点名」场景保留轻量前置参与判断（回不回 / 何时插嘴）。
6. **中心大脑 + 可切换关系型存储 + 预留全设备接入协议**
   - **部署形态**：常驻 Linux 服务器或 NAS 作为中心大脑。
   - **统一存储抽象**：设计标准关系型 Storage Port（`ConfigStore` / `SessionStore` / `MemoryStore` / `CommitmentStore`），避免锁死 Redis Lua 或方言黑魔法；**近期收敛至统一嵌入式 SQLite**（单库事务、跨平台、易备份），**后期可平滑切换 PostgreSQL（含 `pgvector`）或 MySQL**。
   - **设备接入与风险审批（预留扩展口，后期落地）**：PC/手机/智能家居/NAS 节点通过加密反向长连接（WebSocket + 设备配对令牌）连向中心大脑，以 MCP 兼容格式动态上报自身工具清单；动作按三级风险分级——**L0 只读自动执行、L1 可逆低风险自动执行并记账、L2 高危/不可逆/对外发送操作必须经 Owner 一键确认后下发**（复用现有幂等键与 `unknown` 防重放账本）。

---

## 二、旧栈未迁移 / 半迁移功能核对表（Phase 0 摸底）

在 Phase 1 清理 394 个旧 Yunzai 兼容壳前，必须逐项核对下表，确保零遗漏：

| 类别 | 能力 / 模块 | 独立 Core 现状 | 处置建议 |
|---|---|---|---|
| **核心对话与记忆** | 仿真对话、人物记忆、群记忆、对话摘要、语义检索 RAG、统一认知、承诺账本 | **已迁移至 Core**（但与旧 `memoryManager` / `SemanticMemoryStore` / `globalStyleLearner` / `emotionManager` 并存） | Phase 0 修复 Bug 与误判；Phase 1 收敛 25 套记忆为 3 层统一存储接口 |
| **QQ 垂直玩法** | 骰娘 + 团录、三角洲、海龟汤、赛马娘、多平台搬运（B 站/抖音/小红书/YouTube/Pixiv）、B 站高清授权、BT/磁力、群管/入群验证、本地表情包、QQ 空间/红包/送礼 | **已迁移至 Core**（`standaloneAgent.ts` + `agentRuntime.ts` 均已装配） | Phase 2 从 `src/core/` 拆离为独立可挂载扩展包，保持功能可用但不污染核心契约 |
| **命令与观测** | `#观测日志` / `#Hespera调试` | **存在覆盖 Bug**（`operations` 覆盖 `observe` 别名但缺 `case`） | **Phase 0 立即修复** |
| **旧插件专属命令** | `#bl更新`（`apps/update.js`）、`ThinkingForward.js`、`.意图影子` | 未迁移（属 Yunzai 宿主耦合逻辑） | 独立 Core 走发布包/Git 部署，可直接退役 |
| **旧工具差异项** | `GithubTool`（读公开仓库/Issue）、`EmojiSearchTool`（联网搜表情）、`VoiceTool`（火山 TTS） | `VoiceTool` 已迁 `agentVoiceTool`（旧配置未开）；`GithubTool` 部分被 `agentRepositoryTools` 与订阅替代；`EmojiSearchTool` 未独立迁入 Core | 按需补齐为标准 MCP / 轻量工具，不阻断旧壳清理 |
| **历史数据与账号** | 47/51 条缺来源证明的旧群长期记忆、2 个待扫码 NapCat QQ 账号、旧配置中停用的 4 个 MCP 服务 | 保留在旧备份/旧分区（见 `docs/project-status.md`） | 历史记忆保留只读归档，不污染新库；2 个账号与 MCP 按需在控制台重新启用 |
| **旧后台页** | `semanticMemoryWebApp.ts`（Express 挂载页）、`consoleServer.ts` | Core 已有独立 Vue 控制台替代，旧页仍残留在源码中且存在未鉴权令牌泄露 | **Phase 0 立即修复安全漏洞**；Phase 1 随旧控制台一起退场 |
| **Windows 兼容性** | `standaloneAgentConsoleAuth.ts` 强依赖 `process.getuid`、`migration-report.mjs` CRLF 哈希失配 | 仅支持 Linux，Windows 无法直接起独立控制台且迁移校验全红 | Phase 0 修 `migration-report.mjs` LF 归一；Phase 2 解除 POSIX-only 限制 |

---

## 三、分阶段演进路线图

```mermaid
flowchart TD
    P0["Phase 0: 止血消怪与安全加固（当前执行）"] --> P1["Phase 1: 瘦身去双轨 + 3层统一记忆与SQL存储口"]
    P1 --> P2["Phase 2: 拆解上帝文件 + 统一流式 ReAct AgentKernel + 能力外置"]
    P2 --> P3["Phase 3: Console 升级为跨端实时流式 Web/PWA 聊天中心 + 运维节点"]
    P3 --> P4["Phase 4: 全设备贾维斯生态（PC桌面节点 / 语音双工 / 智能家居 / 手机App）"]
```

### Phase 0：立即止血、消除怪异行为与安全加固（当前执行）
**目标**：不破坏现有生产部署，第一时间修掉高危安全漏洞、确认的核心 Bug 和最影响日常体感的硬编码篡改。
- **P0-1 安全漏洞与硬 Bug 修复**
  - 修复 [semanticMemoryWebApp.ts](file:///d:/code/shiloh-plugin/src/modules/memory/infrastructure/semanticMemoryWebApp.ts) 未鉴权泄露管理令牌、只读令牌越权写操作、路径穿越及 SSR XSS。
  - 修复 [agentIntelligence.ts](file:///d:/code/shiloh-plugin/src/modules/conversation/domain/agentIntelligence.ts) 私聊历史被三元运算符整段丢弃的 Bug。
  - 修复 [replyRendering.ts](file:///d:/code/shiloh-plugin/src/modules/conversation/application/replyRendering.ts) 多处损坏正则。
  - 修复 [agentChatCommand.ts](file:///d:/code/shiloh-plugin/src/modules/runtime/domain/agentChatCommand.ts) / [agentRuntime.ts](file:///d:/code/shiloh-plugin/src/core/agentRuntime.ts) `#观测日志`、`#Hespera调试` 被阴影覆盖失效。
  - 修复 [forbiddenWordGuard.ts](file:///d:/code/shiloh-plugin/src/modules/conversation/domain/forbiddenWordGuard.ts) `/pattern/i` 正则 flag 失效。
  - 修复 [JinyanTool.ts](file:///d:/code/shiloh-plugin/src/modules/qqTools/infrastructure/JinyanTool.ts) 漏传 `target` 静默随机禁言成员的危险行为。
  - 修复 [textConversation.ts](file:///d:/code/shiloh-plugin/src/modules/conversation/infrastructure/textConversation.ts) 存在群记忆时清空多轮短历史的问题，以及 `groundFinalReply` 未传入重试导致随口一句话被硬替换成任务故障文案。
  - 修复 [simTools.ts](file:///d:/code/shiloh-plugin/src/modules/simulation/infrastructure/simTools.ts) `simSetRhythm` 拒绝跨午夜作息（如 `23→7`）及 [lifeThread.ts](file:///d:/code/shiloh-plugin/src/modules/simulation/domain/lifeThread.ts) 游戏类型拼成 B 站番剧链接的 Bug。
- **P0-2 解除破坏语义的暴力后处理与误触发硬编码**
  - [replySanitizer.ts](file:///d:/code/shiloh-plugin/src/modules/conversation/domain/replySanitizer.ts)：停止暴力删除正常句首连接词（`"首先/其次/然后/最后/接下来"`）及 `"综上/值得注意的是/随时找我"`，保留安全脱敏与真实伪工具调用剥离；修复贪婪正则与过度宽泛的 `looksLikeToolArguments`。
  - [personaReplyGuard.ts](file:///d:/code/shiloh-plugin/src/modules/conversation/domain/personaReplyGuard.ts) & [chatFailureReply.ts](file:///d:/code/shiloh-plugin/src/modules/conversation/domain/chatFailureReply.ts)：废除整段覆写成 `"你说得对，刚才那几句有点顶着你说了..."`、废除删除 `"抱歉"` / `"我是AI"` / `"建议您→可以"` 的语义破坏改写与 6 句硬编码装傻轮播，改为纯提示词约束与安全兜底。
  - [diagnosticContext.ts](file:///d:/code/shiloh-plugin/src/modules/conversation/domain/diagnosticContext.ts)：收紧触发条件——**必须同时存在真实设备/硬件上下文**才启用电气/温度排障校验，杜绝日常问 `"怎么办"` / `"今天30℃"` 被强制覆写。
  - [builtinToolManifests.ts](file:///d:/code/shiloh-plugin/src/modules/tools/domain/builtinToolManifests.ts)：把 BT 选号正则降级出 `syntax` 强制直通（防止 `"选第2个"` 误触发磁力下载）；清理 `"我的星怒"` 不雅描述与写死的 `"中文翻译（Hespera）"`（[ForgetGroupKnowledgeTool.ts](file:///d:/code/shiloh-plugin/src/modules/knowledge/infrastructure/ForgetGroupKnowledgeTool.ts) 同步清理）。
  - [emotionManager.ts](file:///d:/code/shiloh-plugin/src/modules/memory/application/emotionManager.ts)：修复单字子串误伤（`'烦'`/`'菜'`/`'牛'`/`'棒'`/`'强'`）并移除要求 AI `"回复比较敷衍"` / `"想尽快结束对话"` 的反效果提示词。
  - [simulationRuntime.ts](file:///d:/code/shiloh-plugin/src/modules/simulation/infrastructure/simulationRuntime.ts)：修复群里 `@` 机器人时跳过长程语义召回的问题；去掉预算提示里硬编码的 `"喵"`；移除 `rhythm.ts` 对主人指令强行装困的干扰文案，改为仅在空闲/公域主动互动中体现柔和节律。
  - [personMemoryContext.ts](file:///d:/code/shiloh-plugin/src/modules/memory/infrastructure/personMemoryContext.ts)：修复单用户 opt-out 牵连全机器人所有群禁用摘要/情节/向量检索的“全局核弹开关”问题（按场景和发言者精准隔离，而非全服一刀切）。

### Phase 1：退场旧栈大瘦身 + 记忆收敛为 3 层 + 统一 SQL 存储抽象
**目标**：仓库体积与维护复杂度减半，为抽离 `AgentKernel` 扫清障碍。
- 打 Git 存档标签（如 `archive/legacy-yunzai-final`），删除 394 个旧 Yunzai JS 壳、旧控制台后端、旧 `smartTrigger`/旧 `memoryManager`、`globalStyleLearner` 伪向量引擎、26 个冗余依赖，并将 `docs/replays` 与 `reports` 移出版本库。
- **25 套记忆收敛为 3 层清晰模型**，全部面向统一关系型 `StoragePort`（先落 **SQLite**，兼容未来迁 **PostgreSQL / MySQL**）：
  1. **Working Memory（工作记忆）**：跨端统一对话流 + 滚动摘要（取代 4 套重复消息缓冲）。
  2. **Unified Long-Term Memory（统一长期记忆）**：合并人物事实、群知识、情景记忆、混合语义检索（**唯一一套**向量+BM25 引擎）与有界可归档的证据图（彻底消除 16 MB 单 Key 写满死锁）。
  3. **Commitments & Workflows（统一承诺与待办账本）**：合并 `commitments`、`delegatedMemory`、`ReminderTool`、`agentDeferredAction`，彻底解除“仅限群聊”和 QQ 号格式限制。

### Phase 2：拆解万行上帝文件 + 统一流式 ReAct `AgentKernel` + 能力与人格外置
**目标**：`src/core/` 瘦身成 <1,500 行、完全平台无关的纯净大脑内核。
- **统一对话主循环**：Owner 私域与 Web/App 默认原生流式 ReAct（`stream: true`），1 次主模型直出+原生工具调用；公域群聊仅保留轻量「是否参与」前置决策。
- **拆解 `agentRuntime.ts`（5,451 行）与 `simulationRuntime.ts`（6,419 行）**：
  - 核心契约 `ChannelAdapter` / `SessionScope` / `MessageActionPort` 全面去除 `groupId`/QQ/骰子/红包/B 站字段。
  - **人格扩展包（Persona Extensions）**：将轻量 4 轴情绪、作息节律、个人兴趣/生活线（不限 B 站，通用 RSS/Steam/GitHub/番剧）、QQ 空间互动、轻量群梗学习重做为独立、简洁、可按场景开关的扩展模块，严格服从「办正事/主人指令自动让路」。
  - **QQ 能力外置**：骰娘、海龟汤、赛马娘、三角洲、多平台搬运、BT/磁力、QQ 群管全部转为标准 Extension/MCP 模块。
- **跨平台与协议预留**：解除 `process.getuid` 等 Linux 硬依赖；定义清晰的 `DeviceNodeGateway`（反向 WebSocket + 配对令牌 + MCP 能力注册）与 `ActionRiskPolicy`（L0/L1/L2 三级审批）接口契约，为 Phase 3–4 留好无痛插槽。

### Phase 3：原生跨端流式 Web/PWA 交互中心 + 服务器运维节点（Jarvis MVP）
**目标**：摆脱“只能靠 QQ 找她”的限制，拥有真正属于自己的随时可用的贾维斯控制台。
- 在现有 Console Vue 3 前端基础上升级 **Web/PWA 实时流式对话中心**（先文字与多模态图文/文件，支持 Markdown/代码块原生渲染、工具执行卡片、L2 高危操作一键审批按钮、跨会话无缝续接）。
- QQ / 钉钉（及后续飞书/微信）作为并行移动通道共享同一 Owner 身份与记忆。
- 落地首个受权节点：**自建服务器 / NAS 运维 MCP 节点**（日志巡检、容器监控、备份、异常主动推送），并将定时/事件驱动（日程、Webhook、告警、GitHub/RSS）接入统一事件总线。

### Phase 4：全设备贾维斯生态（后期分批接入）
按你的节奏逐项插到 Phase 2 预留好的 `DeviceNodeGateway` 与多模态接口上：
1. **PC 桌面节点（Windows / macOS）**：本地文件、受审 Shell/脚本、应用控制、剪贴板与屏幕理解。
2. **全双工语音交互**：流式 ASR + TTS + 唤醒词 / WebRTC 低延迟通话。
3. **智能家居与物联网**：接入 Home Assistant / 米家 / HomeKit MCP，结合设备状态与传感器做真正懂上下文的家居联动。
4. **手机伴侣 App（Android / iOS）**：原生通知、位置/围栏触发、系统日程与快捷动作双向联动。
