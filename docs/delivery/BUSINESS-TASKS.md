# 业务任务接口与验收指引

标准多用户 SQL 宿主支持以下接口。旧独立控制台按工作区能力隐藏新入口。任务和运行在提交事务中一起建立，初始状态分别为 `PENDING` 和 `QUEUED`。本期没有后台消费、进度推送或文件上传服务。

## 提交任务

在控制台的「任务 → 业务任务」中打开提交表单会生成一个 UUID。请求结果不明时，重试会携带相同的键和正文。外部系统为每笔业务提交分配稳定的键，使用相同的 JSON 结构。

```http
POST /api/external/tasks HTTP/1.1
Authorization: Bearer <api_key>
Idempotency-Key: ext-invoice-2026-001
Content-Type: application/json

{
  "title": "核对发票",
  "description": "请核对入账记录",
  "subject_ref": {"document": "INV-001"},
  "attachments": [{"name": "invoice.pdf", "reference": "doc-001"}]
}
```

- 只要求非空 `title` 和对象 `subject_ref`。可选字段为 `description`、`packId`、`submitterUserId`、`attachments`、`baselineWorkflowId` 和 `workflowGraph`。附件最多 100 个元数据对象。标题最长 512，描述最长 65536，幂等键为 1 至 128 个非空白可见 ASCII 字符。禁止提交凭据、执行指针和未声明的顶层字段。
- 基准 ID 和直接传图互斥。两者都不传时图为 `null`、修订号为 0。提供图或复制个人基准图时第一版为 1。实例编辑只影响该任务。外部接入方的基准图白名单属于默认提交人，代交不会切换基准图分区。
- 业务正文按对象键递归排序，保留数组顺序和字符串内容，去掉格式空白，按 UTF-8 计算 SHA-256。提交人、租户和根目录共同确定键的作用范围。相同提交人跨客户端共用此范围。改动正文时应换键。
- 首次写入返回 201，幂等重放返回 200。两者都返回 `{"task": ...}`。有权读取时提供任务现状，包含当前运行、图、指针及附件。只有提交权限时，原操作者和原来源仅获得 `taskId` 与 `status`。重放仍核验当前权限。

## 执行边界

提交后创建待处理的业务任务和排队尝试。当前宿主由控制台或已授权的接入方主动流转状态，不会把业务图自动交给个人工作流调度器，也不会仅凭提交就运行设备命令。需要自动处理的部署应由业务控制器认领任务并将状态改为 `RUNNING`。没有控制器时，任务保留在队列中，等待人工操作。

宿主内的受信任工作进程可调用 `businessTasks.advance(taskId, runId, expectedRunVersion, command)` 报告已完成节点或等待事项。每次调用必须使用当前尝试和版本，冲突时重读任务。该方法不对 HTTP 开放，外部接入方只使用下表中的状态流转和审批接口。

## 读取与操作

下表的路径相对于控制台 `/api/tasks` 或外部 `/api/external/tasks`。控制台要求有效登录会话。外部接口只接受单一 Bearer 密钥，不能携带 Cookie、控制台令牌或 URL 凭据。变更请求使用 POST 和 JSON 正文。仅提交新任务要求幂等键。

| 方法与相对路径 | 参数及响应 |
| --- | --- |
| POST 根路径 | 提交任务，见上文 |
| GET 根路径 | `limit` 默认 25，最大 100。按创建时间和任务编号倒序返回 `tasks`、`nextCursor`、`permissions`。下一页原样传回 `cursor=<createdMs>:<taskId>` |
| GET `/{taskId}` | 返回 `task` 详情，读取 `version` 和 `workflowRevision` 后再发起变更 |
| POST `/{taskId}/workflow` | `{"expectedWorkflowRevision":0,"workflowGraph":{...}}`，传入完整新图。在待执行任务上可从 0 挂载第一版 |
| GET `/{taskId}/revisions` | 从新到旧每次最多 5 版，下一页传回 `before=nextBefore` |
| POST `/{taskId}/transition` | 常规动作形如 `{"action":"transition","status":"RUNNING","expectedVersion":1}`。重试用 `retry`，批准用 `approve`，拒绝用 `reject`。这三种动作只传 `action` 和 `expectedVersion` |

任务 `RUNNING` 或 `WAITING` 时可修改未触达的图和活跃节点尚未走过的出口。服务端锁定已完成或活跃的节点、对应泳道绑定及实际走过的历史边。提交时会重读指针并校验整个拓扑。失败、关闭、取消时禁止修改。失败任务显式重试后会新增排队尝试，清空当前指针，保留旧事件、审计及全部图修订。待审批只能由具备审批权限的人或接入方决定，批准回到运行中，拒绝则取消。核验等待与审批等待分开处理。

| HTTP 状态 | 处理建议 |
| --- | --- |
| 401 / 403 | 核对身份、当前授权及提交人是否有效。外部密钥轮换后旧密钥立即失效 |
| 404 `task_not_found` | 任务不可见或不存在 |
| 409 `idempotency_key_conflict` | 同一提交人已用该键提交不同正文，核对调用记录 |
| 409 `conflict`、`invalid_state_transition`、`workflow_frozen_conflict` | 重读当前任务和修订，核对状态及冻结范围 |
| 422 `validation_error` | 检查幂等键、字段白名单、主体类型、图来源、拓扑及分页参数 |

## 角色与接入

- 在「成员管理」配置角色和外部接入。角色接口为 `GET/POST /api/platform/roles`，动作包括 `create`、`update`、`delete`、`assign`。接入方接口为 `GET/POST /api/platform/external-clients`，动作包括 `create`、`update`、`rotate`。修改使用当前 `expectedRevision`。密钥只能在签发或轮换时读取一次。
- `builtin:admin` 与现有 owner 具有全权限。普通成员默认获得 `tasks.submit`、`tasks.read.own`、`tasks.edit_workflow`。读取范围同样约束编辑、流转和审批。跨用户读取需要 `tasks.read.all`，代交另需 `tasks.submit.as_any`。可用自定义角色单独授予 `tasks.transition`、`tasks.approve`、`roles.manage` 和 `clients.manage`。接入方只能配置任务权限。变更角色或绑定会使受影响的会话失效。
- 管理员通过 `POST /api/platform/users` 提交 `{"action":"delete","userId":"...","expectedRevision":1}`。遇到 409 `user_has_tasks` 应停用用户。遇到 409 `user_is_submitter` 应先改绑接入方，或在停用接入方后清空默认提交人和基准授权。
- 迁移顺序和离线恢复要求见[迁移矩阵](MIGRATION-MATRIX.md)与[安全基线](../SECURITY_BASELINE.md)。
