# Hespera Hub 架构

[English](phase2.en.md) · [项目首页](../../README.md)

单个 Hub 负责协调派单、审批、数据持久化和渠道适配，已配对设备负责运行原厂订阅 CLI。Web 控制台与桌面共享设计系统和 Hub 服务契约。

| 层级 | 职责与入口 |
| --- | --- |
| 宿主 | `apps/server/bootstrap` 装配标准和兼容模式，解析主人与角色身份，并接入经过认证的控制台服务。 |
| 核心 | `packages/core` 实现权限裁决、任务调度、设备传输、会话隔离和模型路由。 |
| 存储 | Unified SQLite 保存任务、审批、租约、回执，以及按范围归属的额度与经验数据。 |
| 设备 | 桌面与无头客户端经 `/ws/devices/v2` 协商能力，本机保留登录凭据，并独立核验可执行文件、配置档案和工作区。 |
| 渠道 | `packages/plugin-sdk` 定义 `ChannelAdapterV1`。插件声明渠道和卡片，Hub 校验发起人是否具备操作权。[适配器指南](../channels/adapter-v1.md) |

## 接口入口

以下接口由同一已认证 Hub 源提供。写入使用控制台的授权传输，并接受同样的会话和请求验证。示例给出该传输的 JSON 请求体。

| 路径 | 用途 |
| --- | --- |
| `GET /api/workspace-sessions` | 查看工作台角色和会话，单条会话可绑定一台焦点设备。 |
| `POST /api/task-center/action` | 提交受约束的任务草案或处理已有审批。提交可附带 UUID 幂等键。 |
| `GET /api/account-pool` | 查看订阅账号、API 渠道、窗口额度、路由默认项和首页同源圆环。 |
| `POST /api/account-pool` | 更新号池条目与场景路由。API 密钥由 Hub 环境变量提供，接口提交变量名。 |
| `POST /api/account-pool/:id/probe` | 检查已配置 API 连通性，并返回状态与耗时。 |
| `GET /api/automation` | 查看已配置规则、审批状态和触发记录。 |
| `POST /api/automation` | 提交空闲规则草案，或审批读取到的指定版本。 |
| `GET /api/experience`、`POST /api/experience` | 查看已授权范围的经验和草稿，保存草稿并显式审批、合并、评价或升格。 |

例如，为编码绑定已存在的 API 渠道。

```json
{"action":"scene","scene":"coding","id":"ACCOUNT_ENTRY_ID"}
```

要安排订阅窗口内的后台只读检查，用 `action: "propose_idle"` 提交规则。规则包含 `id`、`workspaceId`、`repositoryId`、`targetRef`，例如以下 `source`。

```json
{
  "kind":"idle_quota_window",
  "provider":"codex",
  "deviceId":"hub",
  "profileId":"main",
  "window":"5h",
  "withinMs":300000,
  "minimumRemainingPercent":30,
  "interactiveReserve":2,
  "units":1,
  "template":"review_pending_work",
  "sessionId":"e22b9a98-cf22-4e19-a38b-2f540652f101"
}
```

再用 `{"ruleId":"night-review","version":"REPORTED_RULE_VERSION","approve":true}` 单独审批该版本。原厂 CLI 模板要求通过验证的本地 Codex 会话、明确的模型授权以及配置窗口的最新额度报告。任务使用固定只读简报和最低优先级，并保留交互容量。触发后沿批准的订阅账号执行。

## 权威记录与数据流

- 工作台会话绑定主人角色与可选的焦点设备。操作依赖设备能力；派单前宿主再次检查任务与审批权限。
- 直播在内存中使用有界缓冲。短效认证领取请求将简报绑定到执行和租约。执行状态由权威回执决定。观看和中断是独立操作。
- 官方订阅在多台设备共享同一账号时只计算一次额度。解除本地人工冷却不会改变上游限流。未报告额度和未配置的 API 月预算显示为未知。
- 经验在检索打分前过滤角色和作用域。每份简报最多附三条已批准参考资料，共不超过 400 tokens。遗忘通过同一 SQLite 写事务清理范围内的经验，并让此前捕获的写回代次失效。
- 外部渠道审批验证来源，并将操作绑定到宿主签发的票据。票据的单次认领和审批落库在一个事务内完成。[渠道审批协议](../channels/approval-callback.md)

[早期 v2 架构图谱](shiloh-v2-agent-architecture.md) · [开发与贡献](../../CONTRIBUTING.md)
