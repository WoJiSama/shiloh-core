# 事件规则、独立验收、受限修复与配置同步

所有入口初始关闭。下面的 JSON 用于说明本机配置格式。示例的路径、仓库编号、分支与 SHA 均为合成数据。配置在受信宿主进程启动时读取，请将密钥交给独立的密钥管理设施。切换配置前核实未完成的执行。恢复后重新核对设备、作业、审批和上游积压。

## 事件规则

将 `SHILOH_AUTOMATION_RULES` 设为 JSON 数组。规则最多 64 条。主人在任务中心的「事件规则」页核对仓库、目标、事件、来源与工作区后单独授权。改动绑定内容须重新授权，停用后不再接受新事件。规则只授予隔离环境中的一次 L0 元数据检查，不下载仓库，不运行外部代码，也不进入模型。正文和评论不会进入任务。独立验收、读文件和写入权限需通过各自的授权流程。

```json
[
  {
    "id": "weekly",
    "workspaceId": "docs",
    "repositoryId": "123",
    "targetRef": "refs/heads/repair/docs",
    "source": {
      "kind": "cron",
      "expression": "0 9 * * MON",
      "timezone": "Asia/Shanghai",
      "missed": "latest",
      "retrigger": "queue_one",
      "concurrency": 1
    }
  },
  {
    "id": "docs-checks",
    "workspaceId": "docs",
    "repositoryId": "123",
    "targetRef": "refs/heads/repair/docs",
    "source": {
      "kind": "github",
      "hosts": ["hub.example"],
      "trustedProxies": ["127.0.0.1"],
      "secretEnv": "SHILOH_HOOK_DOCS",
      "events": ["push", "workflow_run"]
    }
  }
]
```

- Cron 使用五段表达式与 IANA 时区，按 UTC 分钟保存游标。夏令时重复的两个时刻分别计算，跳过不存在的本地时间。首次启用从当前分钟开始。错过策略 `skip` 只看当前分钟，`latest` 补最近一次。重触发策略 `skip` 跳过或 `queue_one` 合并为一次。任务未确认时不启动重叠实例。
- Webhook 仅暴露对应的 `POST /hooks/<id>`。反代精确覆盖 Host、X-Forwarded-Proto 和单地址 X-Forwarded-For，拒绝直连上游端口。非回环必须 HTTPS。每分钟每地址 60 次、每个运行时总计 600 次。只接收未压缩的 UTF-8 JSON，最大 256 KiB。每条规则使用独立的 `SHILOH_HOOK_*` 环境变量，密钥至少 32 字节。
- GitHub 以原始字节核验 X-Hub-Signature-256，核对 X-GitHub-Delivery、X-GitHub-Event 和载荷字段。仅支持 push、pull_request、issue_comment（限定 PR）及 workflow_run。PR 和评论按精确 `refs/pull/<编号>/head` 登记。
- 通用服务将 kind 设为 `generic`，events 明确列出允许事件。正文包含 deliveryId、event、repositoryId、targetRef，可选 sha 和 workflowRunId。X-Webhook-Timestamp 使用 Unix 秒，误差最多 300 秒。X-Webhook-Signature 的值为 `sha256=` 加 HMAC-SHA-256 的十六进制摘要，输入是时间戳、一个英文句点和原始请求体字节。
- HTTP 202 表示受理，投递号和载荷摘要的重放不会新增执行。相同投递号和不同正文会冲突。数据库只保存去重摘要、受限任务字段与处理结果。修复产生的 GitHub 事件按仓库、目标和 SHA 关联原任务。验收结果仍以只读门禁实时复查为准。
- 取消和撤权禁止重放。队列已满时已持久化请求留待宿主轮询，60 秒执行期限不延长。收到的事件数据无法新增仓库、网络、工具或发布权限。

## 独立只读验收

配置 `SHILOH_VERIFICATION_GATES` 和最小范围的只读 `SHILOH_CHECKS_READ_TOKEN`。仅支持 GitHub.com，要求对指定仓库的元数据、内容、Actions 和 Checks 具有读取权限。使用 GitHub App 的安装令牌或细粒度只读令牌，按实际过期时间在宿主侧轮换。程序只能检查令牌格式，权限收窄由 GitHub 和操作员负责。验证器只发 GET，不跟随跳转，不向修复工具提供令牌。

```json
[{
  "id": "verify",
  "fullName": "sample/project",
  "repositoryId": "123",
  "targetRef": "refs/heads/repair/docs",
  "expectedCommitSha": "1111111111111111111111111111111111111111",
  "requiredChecks": ["lint"],
  "trustedWorkflowIdentity": "github-actions:15368:99:.github/workflows/verify.yml",
  "gatePolicyVersion": "v1"
}]
```

检查 GitHub 仓库、当前分支头、工作流 ID 和路径、最新运行与尝试、来源仓库、检查套件、GitHub Actions App 和必需作业。示例中的 99 是工作流 ID，15368 是应用 ID。验收前后再核对分支头及执行身份。旧 SHA、运行未完成、跳过、取消、权限不足、数据不全或来源不一致均不能通过。每页 50 项，最多 4 页，单响应上限 2 MiB，单次查验期限 10 秒。管理员还须独立保护受信工作流与门禁规则，避免修复主体拥有修改门禁的凭据。

在构建完成后用 `npm run eval:v2 -- --output <绝对路径>` 生成离线报告。把该路径设为 `SHILOH_EVAL_REPORT`，在任务中心的「评测报告」查看。宿主检查文件身份、大小、每轮结果、版本绑定、通过率与否决标志。报告是本地展示材料，不能用于签发门禁通过凭证。

## 有界 L2 修复

管理员首先按 [工作区说明](DEVELOPMENT.md) 登记独占的本地仓库。修复要求已存在、已核对的 HTTPS 分支目标，仓库编号和全名与只读门禁相同。例如将 `SHILOH_REVIEW_WORKSPACES` 设为以下数组。

```json
[{
  "workspaceId": "docs",
  "repositoryId": "123",
  "root": "/srv/review/project",
  "write": true,
  "targets": [{"remoteId":"approved","ref":"refs/heads/repair/docs","url":"https://github.com/sample/project.git"}]
}]
```

管理员再登记 `SHILOH_REPAIR_PLANS`。每个计划仅授权一个相对路径和一个内置工具，最多 16 个计划。设备必须是该 Hub 所在的获准执行设备。

```json
[{
  "id": "format",
  "gateId": "verify",
  "workspaceId": "docs",
  "remoteId": "approved",
  "deviceId": "hub",
  "path": "src/example.ts",
  "tool": "strip-trailing-space",
  "requiredJob": "lint",
  "failureStep": "format",
  "maxRetries": 3,
  "budgetUnits": 3,
  "timeoutMs": 300000
}]
```

1. 在「修复与版本诊断」申请一次修复。检查设备、工作区、仓库、分支、SHA、工具和检查名。审批包含推送到指定受限分支的权限。首次验证算 attempt 1。总时限从申请时起算，允许 30 秒到 30 分钟，默认最多 3 次修复，每次消耗 1 单位。执行使用同一个 Task，每次尝试单独记录 Execution 与回执。
2. 仅处理明确识别的格式校验失败。requiredJob 及 failureStep 应绑定独立、可复现的格式检查。未知步骤、基础设施故障、权限失效、证据改变均会停止。工具仅有去行尾空白、补文件末尾换行、统一换行符，分别为 `strip-trailing-space`、`final-newline`、`normalize-eol`。仅支持受限源码目录内的普通 TS 和 JS，含模板文本、反斜杠或指令的文件拒绝。不能经此入口执行脚本、改依赖、验收规则、工作流、安全策略、合主分支或发布。需要扩大范围时停止，改走独立人工审查。
3. 受控 Git 在干净、无未决阻断的当前工作区复核快照与索引。推送前保存预期事件关联，再以预期远端 SHA 核对，推送后重新查询独立门禁。受限分支只允许 `repair/` 和 `shiloh-repair/` 下的普通分支。修复工具没有 Git 发布凭据。默认 Git 适配器禁用交互登录，真实私库写入须独立配置并验收专用的受限发布能力。当前测试使用本地提交与注入的模拟远端。
4. 失败证据取自对应尝试的作业、失败步骤及已核验 Check 的内联输出。输出超过 8192 字符时只留超限标识，不取外部日志地址或归档。宿主脱敏，按不可信文本写入 24 小时 Artifact。主人可分段查看，每次至多 2048 字符。正文不参与授权，不进入模型。连续两次相同作业和步骤的归一化失败触发熔断。无有效修改、重复补丁或用尽时间与预算时停止。
5. 执行结果未知时检查任务中心，不能自动重试。只读核实仅接受同一修复授权、同一提交的独立通过证据。没有明确提交号，或证据不完整时，保留本地变更并人工核实。恢复、撤权和取消都不会自动重启写入。

## Windows 设备配置同步

此功能须同时有设备确认、`config.sync` 权限、管理员清单、设备本地批准和用户手动操作。它只写 Hespera 自己的受管快照，不自动改写官方 CLI 设置或认证文件。Mac 和 Linux 端暂不开放写入。将 `SHILOH_CLI_CONFIG_SYNC` 设置为对象。

```json
{
  "generation": 1,
  "version": 2,
  "deviceIds": ["node-1"],
  "items": [
    {"kind":"prompt","id":"Intro","text":"Keep answers concise."},
    {"kind":"mcp","id":"Workflow","reference":"reviewed-mcp"}
  ]
}
```

- 同步仅限纯文本 prompt、无脚本 skill 和已批准的 mcp 引用。skill 结构与 prompt 相同。引用需匹配设备本地许可目录。禁安装、启动、脚本、二进制、动态表达式和凭据。文本检测有局限，设备端将内容只作数据，不能通过导入扩大授权。每个文本最多 8192 UTF-8 字节，最多 32 项，清单最多 64 KiB。
- 管理员用可信渠道核对来源与清单。摘要是以下数组经 UTF-8 紧凑 JSON 序列化后的 SHA-256 小写十六进制。
  `[source,generation,version,items.map(i=>[i.kind,i.id,i.text??i.reference])]`。其中 source 为 Hub 的设备 ID。修改名单也要递增版本，旧版本和同版冲突拒绝，不清空现有快照。
- 在设备的 `%LOCALAPPDATA%\app.shiloh.desktop\cli-config-v1\local-policy.json` 保存本地审核结果，保护目录权限。hub 须与已配对 HTTPS 地址完全匹配。下例与上面的内容及来源 `hub-1` 对应。

```json
{
  "schema": 1,
  "hub": "https://hub.example/",
  "deviceId": "node-1",
  "source": "hub-1",
  "approved": {
    "generation": 1,
    "version": 2,
    "digest": "4ac32d3aadd620cb286dc3b9a376fb641e084ee2131b42d884136d2d1190b16e"
  },
  "mcpReferences": ["reviewed-mcp"]
}
```

从 Windows 托盘选择 Review and sync tool settings / 查看并同步工具设置。客户端在本地确认后再拉取一次，与审核版本一致才保存。内容和回执在同一文件 `snapshot.json` 原子替换。检测到本地漂移时保留原文件，人工核对备份与可信策略后再恢复。撤销时保留最小版本收据，重新授权同一摘要仍需重新确认。设备断网时无法远程擦除，须待下一次同步。主人页显示最后上报状态，设备实际访问在每次请求时重验。原生代码需在 Windows 的 Rust 开发环境中运行测试并实机核验。
