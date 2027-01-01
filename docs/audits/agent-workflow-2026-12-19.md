# Hespera v2 Agent 工作流审计

2026-12-19，基于 `b6ef1e5`，含第二轮修复。检查范围为独立 Core 的模型配置与启用、Web 和 QQ 及配对设备入站、AgentKernel 回合与审批、回复投递、记忆整理、提醒和后台自省。兼容流程只跟踪了与这些路径共享的模型配置和调用入口。功能测试使用合成凭据与隔离数据，没有使用截图中的凭据或向真实用户发送测试消息。

## 结论

**截图中的保存失败来自凭据字段约束。** 原页面将整个输入当成环境变量名，服务端也只接受一个渠道及其环境变量引用。HTTP 429 是已启用模型的测试结果，单凭它无法判断新模型名称是否存在、密钥是否有效或账户是否有余额。

现可在原渠道直接输入新模型、新 API 地址和 API Key，也可保留旧渠道并添加另一条。切换地址时需重新输入密钥或明确选择服务器上的环境变量。加密密钥与实例、能力和地址绑定。提交成功后密钥输入清空，新请求使用新配置。备份和恢复步骤见[控制台说明](../../console/README.md#独立-core-模型配置)。

后续复查发现，所有非空配置提交原本都会中止宿主执行，前端又只允许新进程解除锁定。现将模型渠道、推理设置、工具与功能开关、群管策略改为在持锁发布后同步更新。隔离 Linux 环境下五组测试共 107 项通过，包括在同一个已登录的控制台连续提交、实际请求发往新的模拟端点、QQ 保持同一连接、Redis 租约不变、跨重启重读、旧版本提交被拒绝及运行时切换失败后暂停执行。涉及账号、绑定或启动资源的变更仍需重启。提示条仅在需要核对或重启时出现在工作区顶栏下方。

本报告把可能重复执行、误报完成或混淆信息归属的问题列为 P1。P2 包括配置易用性、额外调用、统计与可观测性问题。下表为第一轮修复及对应的验证入口。后文说明第二轮修复和使用边界。

## 已处理的问题

| 阶段 | 原先的表现与影响 | 当前行为和证据 |
| --- | --- | --- |
| P2 配置保存与探测 | 浏览器拒绝直接填写密钥。测试旧模型的结果和新草稿并排出现 | 密码输入与环境变量分开，提交新密钥优先。测试注明模型，编辑时清除过期结果。见[页面测试](../../console/frontend/src/lib/standalonePersistencePages.test.ts) |
| P2 模型选择 | 前后端均只使用第一个渠道，限流时没有可选的其他渠道 | 1–8 条渠道按整数权重平滑轮询。v2 工具回合固定同一渠道，首个请求收到 429 且尚无输出时可切换一次。没有输出后的重试或跨能力回退。见[加权与重载测试](../../tests/standaloneModelPool.test.js) |
| P2 群聊预判 | 当前消息既作触发文本又出现在最近历史中，挤占一条上下文 | 只向预判提供当前入站之前的历史。见[预判测试](../../tests/typescript/wp4ParticipationAndClassifier.test.ts) |
| P1 回合结束 | 空输出、只输出推理或被截断的工具请求可能被当作成功。流提前断开时可能执行残缺批次 | SSE 需有结束标志，明确截断或内容过滤时拒绝派发该轮工具。空答报失败，保留主动静默、待审批和已成功写入后明确停止的语义。见[内核测试](../../tests/typescript/agentKernel.test.ts) |
| P1 回复投递 | QQ 可能发送失败前的半句、启动群冷却并写入助手记录。设备可能把残句当成审批说明 | 按最终状态投递，失败不发残句，已存在的审批保留提示。宿主检查后统一发送的 Web 和语音分片也跳过错误回合。见[QQ](../../tests/typescript/qqAgentKernelRouter.test.ts)和[设备测试](../../tests/typescript/deviceOtaAndCrossTask.test.ts) |
| P1 工具执行 | 写操作抛错会被当成明确失败，模型可能原样再次写入。无效 JSON 还会发起审批 | 派发前输入错误返回模型纠正。可能已写入的异常记为结果未知，同回合拒绝相同工具和参数再次写入。审批前要求参数能解析成 JSON 对象。见[执行逻辑](../../src/modules/kernel/infrastructure/agentKernel.ts) |
| P1 审批结算 | 60 秒租约短于部分工具的 120 秒时限。固定审批时间还可能让迟到结果覆盖已失租状态 | 按工具时限续租，使用推进中的时钟，结果返回后再核验。模拟时钟覆盖 90 秒内成功和 180 秒后仍保留未知状态。见[审批测试](../../tests/typescript/agentKernel.test.ts) |
| P1 提醒重复 | 使用同一请求 ID 和参数重发 Web 或设备请求会创建两条提醒 | 同一作用域及请求的相同提醒复用账本记录。两种入口各由 2 条降至 1 条，保留 QQ 历史幂等键。见[复现记录与边界](agent-replay.md) |
| P1 记忆归属 | 多人群聊内无效来源会回退到最后发言人。不同人的相同偏好可能被合并或替代 | 多人来源不明确时跳过候选。公开域按主体去重、替代，向量要求同一模型。见[记忆测试](../../tests/typescript/butlerMemoryAndBriefing.test.ts) |
| P2 整理进度 | 关闭摘要后反复处理同一批信息，两项操作都关闭仍可能调用模型。只取最近 50 个会话使旧会话长期轮不到 | 单独保存事实提取进度，两项都关闭时跳过调用。会话按时间和范围分页，整理不改变最近活跃排序。见[整理器](../../src/modules/memory/infrastructure/butlerMemoryConsolidator.ts) |
| P1 周期调度 | 慢任务跨越下一次排期后，可能在结束时立即重复派发 | 从实际结束时刻计算下个未来排期。见[调度测试](../../tests/typescript/jarvisEventBus.test.ts) |
| P2 自省 | 跨主体或跨模型向量可能生成错误去重建议。按最早排期取样可能漏掉近期失败 | 区分主体和向量模型，优先取最近更新的 200 条相关承诺。见[自省测试](../../tests/typescript/phase9AutonomyAndReflection.test.ts) |

## 模型实际去向

| 配置 | 调用方 | 注意事项 |
| --- | --- | --- |
| 主对话 `model` | v2 聊天、图片、工具续轮、记忆整理及使用主模型的后台工作 | 所有渠道都可能收到同类资料。权重决定选中次数，不能保证相同的 token 量或费用 |
| 主动发言判断 `textTriggerModel` | QQ 轻量参与预判，兼容模式的文字触发 | v2 未配置时使用主对话，预判与真正回复分别选路 |
| 开发 `developmentModel` | 编程工作器、自建文字工具作者 | 未配置沿用主对话，显式配置后按本组权重选路 |
| `vision`、`personMemoryExtraction`、`midtermSummary`、`groupMemoryExtraction` | 原仿真和兼容的识图、提取、摘要等路径 | v2 内核直接提交图片，并在一次整理请求中生成摘要和记忆。页面标出两套流程的区别，未将主人会话转发到旧提取渠道 |

对应入口为[宿主装配](../../src/bootstrap/standaloneAgent.ts)、[v2 运行时](../../src/bootstrap/standaloneJarvisRuntime.ts)和[模型选择器](../../src/bootstrap/standaloneModelPool.ts)。只有 v2 流式提供器的首次请求支持本文所述的 429 切换。兼容流程和专用模型调用也使用权重和冷却。权重与冷却状态随进程重启重置。

## 第二轮修复及使用边界

1. **P1，重复请求。** Web 和设备携带稳定请求编号时，调用模型前先在 SQLite 登记。同一内核并发请求等待原结果，重启后可复用仍可见的消息和审批。相同编号改正文会被拒绝。明确在写入前失败可以重试，可能已写入或进程中断时阻止自动重跑。外部服务未回执时仍需核对实际结果。定向任务更换附件须使用新编号。见[重放及迁移记录](agent-replay.md)。
2. **P2，非主 Agent 的自动整理。** [整理器](../../src/modules/memory/infrastructure/butlerMemoryConsolidator.ts) 对主 Agent 和配置的 QQ Agent 去重，每个 Agent 的主人域与公开域分别维护进度，最多并发处理两个 Agent。覆盖同群、同时间戳、超过单页的会话。见[整理测试](../../tests/typescript/butlerMemoryAndBriefing.test.ts)。
3. **P2，推理强度。** v2 [OpenAI 请求](../../src/modules/kernel/infrastructure/openaiStreamingProvider.ts) 按主对话默认值和候选渠道覆盖值传递 `reasoning_effort`，禁思考时省略。仅在服务商用 400 或 422 明确拒绝这个字段时移除并在同一渠道重试一次。见[请求体测试](../../tests/typescript/wp5ButlerIntelligence.test.ts)。
4. **P2，自省统计。** [周报](../../src/modules/memory/infrastructure/butlerReflectionService.ts) 改为通过 SQLite 按 Agent 或主人统计最近七天内更新的承诺与跨设备任务，待审批不限年龄。测试覆盖 211 条已完成承诺和 217 条失败任务。给模型的失败明细各限六条。统计依据当前账本状态，被后续状态覆盖的周期执行记录无法追溯。
5. **P2，限流与诊断。** 429 渠道暂停参与新请求，有效 `Retry-After` 限制在 1 秒至 15 分钟，否则从 30 秒指数退避到 5 分钟。到期自动恢复，成功后重置。全部冷却时不发起网络请求。切换只记录尝试，最终失败才报告模型错误。见[模拟时钟和真实内核测试](../../tests/standaloneModelPool.test.js)。

## 验证记录

- 最终后端构建、测试编译和便携套件成功，634 个文件，6,568 项通过，18 项因隔离运行器或符号链接权限跳过，0 项失败。[模型套件](../../tests/standaloneModelPool.test.js) 包含实际 Web 内核工具续轮和模拟 HTTP。
- 前端类型检查和构建成功，43 个文件共 536 项通过。Chrome 加载构建产物并拦截所有接口，模拟旧模型 429、修改地址和密钥、提交、清空密码框，检查桌面和 390 像素窄屏。
- `npm run test:boundaries` 通过，`npm run eval:v2` 的 8 个合成场景全部通过。离线模型输出不证明真实供应商的模型名称、配额、工具能力或回复质量。
- 第二轮在 Linux 使用独立网络、临时目录及非特权账号，运行[配置 HTTP 提交与重载](../../tests/standaloneAgentConsoleConfiguration.test.js)、[持久化](../../tests/standaloneAgentConsolePersistence.test.js)和[模型池](../../tests/standaloneModelPool.test.js)共 94 项，全部通过。覆盖 YAML 和 SQLite 的实际事务、加密凭据重载、权重选择及失败恢复。未通过修改线上模型配置来执行验收。
- 使用隔离 Redis、模拟 OneBot 与真实宿主运行[进程重载](../../tests/standaloneAgentConsolePersistenceStartup.test.js)和[控制台 CLI](../../tests/standaloneAgentConsoleCli.test.js)。首次打包遗漏前端，首页 503。补齐前端构建产物后 9 项全部通过，含管理员保存新密钥及加权渠道后自动重载、沿用原会话读取新配置。
- 跨模块回归发现 Web 历史图片上下文使用的消息引用也被当作重发编号。现区分 Web 客户端请求编号和配对设备的来源标记，普通历史引用仍可重建上下文。见[多模态用例](../../tests/typescript/mcpBridgeAndMultimodal.test.ts)。
