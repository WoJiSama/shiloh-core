# Shiloh v2 演进总蓝图

> 本蓝图记录演进目标与落地顺序。当前代码入口与部署证据分别见[架构图谱](../architecture/shiloh-v2-agent-architecture.md)和[项目进展](../project-status.md)。

## 一、已锁定核心决策

1. **全站统一命名 `shiloh` / 希洛**：全仓库代码、前端、测试、脚本、配置、CI 与全部文档彻底清理历史遗留前缀并统一为 `shiloh`（独立发行包 `shiloh-agent`、控制台 `shiloh-console`、服务 `shiloh-agent.service` / `shiloh-server-ops.service`、环境变量 `SHILOH_*`、路由 `/shiloh/*`、Redis 前缀 `shiloh-agent:` / `shiloh:`）；线上迁移至 `/opt/shiloh-agent` 且不保留旧目录软链；Web 管家主入口改为 `/#/shiloh` 并自动兼容跳转 `/#/jarvis`。
2. **设备永久在线 + 受控一键 OTA 更新**：服务端统一 SQLite 持久化设备注册表与轮换凭证哈希，设备本机 `0600` 文件持久化轮换后的重连凭证（重启自动无感重连）；主控托管轻量 `shiloh-node` 更新包与 SHA-256 清单，支持在 Web/QQ 发起单台或批量一键更新（带确认、原子替换、启动失败自动回滚）。
3. **跨设备协同与未来桌宠双身份协议底座**：扩展 `/ws/devices` 为双身份统一协议（每台设备既是「执行端」也是「互动入口」），支持任意设备发起自然语言指令与跨设备任务派发，并接收主控下发的气泡、进度、情绪与状态提示事件（桌宠客户端 UI 留至 Phase 9+ 套壳直连）。
4. **QQ 渠道全面切入 `AgentKernel` 并退役旧拟人硬编码栈**：QQ 主人私聊走全能力 `owner` 管家模式（共享统一 SQLite 记忆、控设备、L2 审批、提醒、一键更新）；QQ 群聊走 `public` 隔离域 + 轻量自然参与门控 + 按群按需挂载实用扩展包（表情包、搜索、视频、骰子等），彻底清除旧硬编码拟人/怪异调度栈。
5. **真人管家大脑与生态升级**：对话空闲后台静默自动提炼偏好/事实/待办与滚动摘要，复用 `EmbeddingGateway` / `RerankGateway` 启用 FTS5 + 向量语义混合召回；主动发言遵守免打扰且保持克制（晨报/晚间复盘、设备与服务异常、到期提醒、跨设备长任务完成）；桥接 `MCPClient` 接入通用工具生态；打通 Web 与 QQ 多模态理解及流式语音；提供 Web 长期记忆管理与跨设备任务/更新控制台。

## 二、阶段路线图

- **Phase 6A**：全栈彻底改名 `shiloh`（仓库 + 生产 `124.223.95.142` 原子无损迁移）
- **Phase 6B**：设备永久重连 + 受控一键 OTA 更新 + 跨设备双身份协议底座 + 本机 `shiloh-server-ops.service` 实装
- **Phase 7**：QQ 私聊与群聊全面切入 `AgentKernel` + 彻底退役旧拟人硬编码栈
- **Phase 8**：后台自动记忆沉淀 + Embedding 混合召回 + 晨报/复盘 + MCP Client 生态 + 多模态 + 记忆与跨设备面板
- **Phase 9A（本地实现）**：主人目标追踪、周度自省与记忆健康复盘，以及由 `qq-group-governance` 承接的事件驱动群治理。Shiloh Hub 提供对应管理面板。
- **Phase 9B（已上线）**：扩展双身份协议，支持桌面伴侣对话、同步和主人审批，提供 Windows 回环伴侣、WebView2 窗口与一键发版/OTA 脚本。
- **Phase 10（桌面轻桌宠伴侣 v2）**：服务器权威情绪状态机与 `web:default` 统一流式对话/历史同步、主动事件气泡推送、Windows 实用工具箱 v2（进程/内存/磁盘/端口、文件搜索、安全打开、媒体控制、L2 审批受控 Shell/杀进程/锁屏与上一前景窗口感知）、440×620 无外框毛玻璃流式 UI 与立绘换肤，以及 Windows 11 原生四窗体协同外壳（轻桌宠挂件 + 不抢焦点气泡 + 可缩放 Acrylic 抽屉 + 原生区域框选截图）。跨平台桌宠和可选域名 HTTPS/`wss://` 接入留在后续规划。

## 三、旧后台能力的设计意图 → Shiloh v2 新架构承接清单

> 原则：**设计上重视每一项旧能力的真实目的，实现上彻底告别旧栈的高耗能轮询与隐式状态，在新内核上以更克制、可观测、低成本的方式重构。**

| 旧后台模块 | 原始设计意图（值得重视的价值） | Shiloh v2 新架构承接状态与后续方向 |
| --- | --- | --- |
| `personal_work` / `personal_follow` | 让 AI 持续跟进主人关心的话题或项目并主动产出进展 | **Phase 9A 与 WP5 承接**。`ButlerGoalTracker` 原子保存 `butler-goals.json`，按每日预算与安静时段进行只读研究，将进展写入统一记忆并提供给事件总线和简报。目标由主人工具或 Web 主动追踪面板管理。 |
| `personal_review` / `simulation_reflection` / `cognition_consolidation` | 定期复盘自身表现、修正认知偏差、沉淀长期经验与偏好 | **Phase 8、9A 与 WP1、WP5 承接**。`ButlerMemoryConsolidator` 整理摘要与长期记忆，向量化使用配置的提供方。`ButlerReflectionService` 做周度或手动记忆健康扫描及 7 日执行复盘，清理建议由主人审阅。 |
| `simulation_health_check` / `health_report` | 主动巡检连接、磁盘、错误率并在异常时及时告警 | **已由 Phase 3/6B/8 全面升级替代**：`EventBus` + `shiloh-server-ops.service` + `OwnerBridge`（静默分级 + critical 穿透）+ `ButlerBriefingService` |
| `person_memory` / `conversation_memory` / `semantic_memory` / `group_memory` / `style_learning` | 多维度记人记事、跨轮语义检索、自然贴合上下文 | **已由 Phase 1/2/8 全面升级替代**：统一 3 层 SQLite 存储（工作摘要 + FTS5/向量混合长期记忆 + 承诺）+ `owner`/`public` 严格信任域隔离 + 可插拔 `PersonaExtensionPipeline` |
| `group_control_tick`（旧 Redis 扫描任务） | 群入群验证超时清理与群风控治理 | **Phase 9A 承接**。`qq-group-governance` 按群启用，支持入群验证、刷屏与广告风控。仅在存在挂起验证时安排验证超时任务，治理结果可在 Web 群治理页面审计。 |

## Agent 内核与大脑专项优化（WP1–WP7，已完成本地实现与离线验证）

| 工作包 | 本地交付 |
| --- | --- |
| WP1 | SQLite Schema v3 增加 FTS5 与混合检索改进，按范围核验整理来源和记忆替代，补齐访问更新、积压整理与保留策略。 |
| WP2 | 静态模型提示与动态资料分隔，加入时钟、消息时间和 QQ 引用。只读并发、工具超时、字符预算及无工具收尾让回合可以在边界内继续。审批续跑和出站均走内核边界。 |
| WP3 | 装配四个通用能力包，按作用域渐进发现工具，补充设备标识与委派防递归。 |
| WP4 | QQ 群轻量旁听预判限时且失败时静默。区分主人直达、公开点名与公开旁听，支持模型主动保持沉默。 |
| WP5 | 目标聚焦查询、受控 HTTPS 摘录及发现替代。目标工具支持完整生命周期，自省依据持久化失败记录，简报时段持久化并纳入近期目标进展。 |
| WP6–WP7 | 本地 Turn Trace、合成离线评估、架构与安全文档对齐，并运行 v2、Phase 9B 及 WP1–WP6 的联合回归。 |

运行时入口、存储、授权与历史模块归属见架构图谱。本节交付范围为本地实现与离线验证，生产部署与真实模型和渠道验收见项目进展。[架构图谱](../architecture/shiloh-v2-agent-architecture.md) · [项目进展](../project-status.md)
