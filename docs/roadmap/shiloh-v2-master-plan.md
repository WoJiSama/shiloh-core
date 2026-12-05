# Shiloh v2 演进总蓝图（Phase 6A → Phase 8）

> 本蓝图记录了 `/grill-me` 深度对齐确认的产品与架构决策、实施顺序、安全边界及验收标准。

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
- **Phase 9A（已完成）**：以 Shiloh v2 新架构重构旧后台三大高价值能力——目标驱动主动追踪代理（`ButlerGoalTracker` + 预算/静默期/只读门控）、周度管家自省与记忆健康复盘（`ButlerReflectionService` + 人工采纳/忽略建议）、纯事件驱动 QQ 群治理扩展包（`qq-group-governance`，彻底移除 `group_control_tick` 与 Redis `SCAN` 轮询）及 Shiloh Hub 控制台完整可视化面板
- **Phase 9B+（后续规划）**：基于双身份协议的跨平台桌宠/桌面轻交互终端 + 可选域名 HTTPS/`wss://`

## 三、旧后台能力的设计意图 → Shiloh v2 新架构承接清单

> 原则：**设计上重视每一项旧能力的真实目的，实现上彻底告别旧栈的高耗能轮询与隐式状态，在新内核上以更克制、可观测、低成本的方式重构。**

| 旧后台模块（现已随 `retireLegacyPersonaLoop` 停跑） | 原始设计意图（值得重视的价值） | Shiloh v2 新架构承接状态与后续方向 |
| --- | --- | --- |
| `personal_work` / `personal_follow` | 让 AI 不只被动问答，而能持续跟进主人关心的话题/项目并主动产出进展 | **Phase 9A 已完成**：`ButlerGoalTracker`（`butler-goals.json` 原子存储 + 每日预算与安静时段门控 + L0 只读研究 + 进展写入统一记忆/事件总线/简报 + `shiloh_track_goal` / `shiloh_list_goals` 工具 + Web「记忆与知识 → 主动追踪」面板） |
| `personal_review` / `simulation_reflection` / `cognition_consolidation` | 定期复盘自身表现、修正认知偏差、沉淀长期经验与偏好 | **Phase 8 + 9A 已全面完成**：第一层 `ButlerMemoryConsolidator` 空闲自动摘要与 `BAAI/bge-m3` 向量化；第二层 `ButlerReflectionService` 周度/手动记忆健康扫描（重复/陈旧/缺向量）与 7 日执行统计，所有清理建议均需本人在 Web「记忆与知识 → 周度自省」审阅采纳 |
| `simulation_health_check` / `health_report` | 主动巡检连接、磁盘、错误率并在异常时及时告警 | **已由 Phase 3/6B/8 全面升级替代**：`EventBus` + `shiloh-server-ops.service` + `OwnerBridge`（静默分级 + critical 穿透）+ `ButlerBriefingService` |
| `person_memory` / `conversation_memory` / `semantic_memory` / `group_memory` / `style_learning` | 多维度记人记事、跨轮语义检索、自然贴合上下文 | **已由 Phase 1/2/8 全面升级替代**：统一 3 层 SQLite 存储（工作摘要 + FTS5/向量混合长期记忆 + 承诺）+ `owner`/`public` 严格信任域隔离 + 可插拔 `PersonaExtensionPipeline` |
| `group_control_tick`（旧 15s 全库 `SCAN COUNT 30`） | 群入群验证超时清理与群风控治理 | **Phase 9A 已全面升级替代**：已彻底移除旧 `group_control_tick` 与 Redis `SCAN`；新建纯事件驱动扩展 `qq-group-governance`（按群 opt-in、默认安全 `dryRun`、本人豁免、无挂起验证时 0 定时器、支持入群验证/刷屏/广告治理与 Web「渠道与群聊 → 事件驱动群治理」实时审计） |
