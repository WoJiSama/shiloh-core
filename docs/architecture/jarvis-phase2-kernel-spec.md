# Jarvis Phase 2 内核架构规范

## 单循环流式 ReAct

通道适配器把消息、经核验的身份与场景、取消信号和授权租约映射为 `KernelTurnInput`。`AgentKernel` 以 `UnifiedScopeKey` 访问会话、长期记忆与承诺，由通道适配器消费 `KernelStreamEvent` 并负责投递。

| 回合分类 | 入口与参与规则 |
| --- | --- |
| `owner_direct` | 已验证的 Owner 私域对话，直接进入主循环。 |
| `public_addressed` | 公域明确呼叫或指令，直接进入主循环，仅装配该公域场景可见的记忆与工具。 |
| `public_ambient` | 公域未点名旁听，经轻量参与预检后决定进入主循环或发出 `skipped`。 |

主循环以 `stream: true` 调用主模型，逐步发出文本、推理和工具事件。原生工具调用经参数与权限校验后执行，结果作为同一循环的下一轮输入。L2 调用先写入待审批承诺并发出 `approval_required`，Owner 确认后才可领取派发。模型调用和外部副作用前复核当前授权，取消或撤权终止后续派发。[内核契约](../../src/contracts/agentKernel.ts)

## 可插拔人格扩展

情绪、作息、生活兴趣、群文化与社交互动通过 `PersonaExtensionPipeline` 按场景装配，按平台和信任域过滤，可审计地合成提示词。

**Task-First 铁律**适用于 `explicit_task`、`device_control` 和 `owner_command`。进入这些回合即置 `taskFirst`，在调用扩展前跳过情绪、节律、生活线、群梗与社交状态，确保零提示词注入、零参与干预和零工具权限变化。[人格扩展契约](../../src/contracts/personaExtension.ts)

## 能力注册与 QQ 垂直解耦

启动层向 `CapabilityExtensionRegistry` 挂载能力包或 MCP 工具。注册表按清单的平台、信任域和场景开关解析工具，内核消费统一的 `KernelToolDefinition`，执行前仍复核当前权限。

| QQ 扩展 | 职责 |
| --- | --- |
| `qq-dice` | 骰娘、规则与团录 |
| `qq-games` | 海龟汤、赛马娘等小游戏 |
| `qq-media-relay` | 多平台媒体搬运 |
| `qq-torrent-magnet` | BT 与磁力工作流 |
| `qq-group-admin` | 群管与入群验证 |
| `qq-social-qzone` | QQ 空间及平台社交动作 |

QQ 扩展在适配层保有平台权限和回执规则。核心的通道、存储与工具契约使用通用身份和场景，QQ 接收账号及群号由绑定解析。[能力扩展契约](../../src/contracts/capabilityExtension.ts)

## SQLite 双写影子镜像

`UnifiedStoragePort` 统一工作记忆（消息流与摘要水位）、长期记忆（事实、证据、撤回和擦除）及承诺账本（风险、租约、结果与幂等键）。

1. 暂停候选库派发，按已验证的 Agent 绑定回灌快照。现有存储继续服务读取，工作消息、长期条目、隐私变更和承诺使用同一稳定标识双写 SQLite。
2. 按绑定比较条目数量、来源、序列与摘要水位、擦除状态、租约及 `unknown` 结果，覆盖 Owner 私域和多个公域。影子写入失败记录差异，可按稳定标识补齐。
3. 校验通过后按场景灰度切换读取。派发切换先暂停旧领取并核对存量租约，再启用 SQLite 的唯一领取端。回退时同样转移派发权并核对未知结果，验收完成后归档旧键空间。[统一 SQL 存储规范](unified-sql-storage-v1.md)

## 反向 WebSocket 设备网关

Phase 2 提供 `DeviceNodeGateway` 与传输接口。Phase 3 接入 Server/NAS 运维节点，Phase 4 复用协议接入 Windows/macOS PC、智能家居桥和 Android/iOS 手机伴侣。节点主动建立加密 WebSocket，适配器仅转交当前已认证连接的帧与断线事件。

1. Owner 绑定设备身份后签发默认 5 分钟有效的一次性配对票据。节点发送 `auth_hello`，携带设备 ID、票据或会话令牌、版本和能力清单。
2. 网关以恒定时间比对 SHA-256 摘要，消费配对票据并以 `auth_ok` 返回新的会话令牌和心跳间隔，凭据无效时返回 `auth_error`。会话摘要在网关实例内跨断线保留，每次成功认证轮换并关闭被取代的连接。
3. `register_capabilities` 原子替换经校验的 MCP 兼容工具清单。网关按 Owner 投影 `device__<设备>__<工具>`，通过 `invoke_tool` 发送调用并按 `requestId` 匹配 `tool_result`。换连接或换清单后须重新投影。
4. `heartbeat_ping` 和 `heartbeat_pong` 按网关时钟更新存活时间，默认静默超过 90 秒断开。显式撤销清除会话和配对凭据，并发送 `revoke` 后关闭连接。[设备协议契约](../../src/contracts/deviceGateway.ts)

| 风险级别 | Owner 派发条件 |
| --- | --- |
| `L0_READ` | 声明 L0 且标记只读，可自动查询。 |
| `L1_SAFE_WRITE` | 声明 L1 且标记可逆，可自动执行并记账。 |
| `L2_CONFIRM_REQUIRED` | 高风险清单、显式 L2、未分级或缺少对应只读／可逆标记，须经 Owner 确认。 |

公域无权使用任何设备工具。派发前同步与异步复核 Owner 授权。断线、超时、取消或撤销时，尚未收到回执的调用结算为 `unknown`。账本排除自动重放，待核实节点回执或设备状态后由 Owner 决定后续动作。

## Windows 与 Linux 控制台认证

两端共用 scrypt 密码验证、恒定时间比较、会话 Cookie 与 TTL、登录限速、首用户授权和撤权租约。凭据存储校验绝对规范路径、常规单链接文件及大小上限，固定目录与文件身份，以独占锁、同步临时文件与原子发布或替换提交。

Linux 保留 UID、目录 `0700`、凭据文件 `0600`、`O_NOFOLLOW`、`O_NONBLOCK` 和父目录同步。Windows 使用规范路径和文件标识拒绝符号链接及 junction，以目录 ACL 限制部署账户之外的访问。Windows NTFS 上首写通过独占硬链接发布，更新通过重命名原子替换。[控制台认证实现](../../src/bootstrap/standaloneAgentConsoleAuth.ts)
