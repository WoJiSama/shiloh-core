# 希洛（Shiloh v2）

**`shiloh-core`** 是可独立部署的 AI 管家和 QQ 群聊伙伴。她用同一个 `AgentKernel` 在 Web Hub、QQ 私聊和群聊、配对设备间处理对话、记忆、提醒和工具任务。

## 从哪里使用

| 入口 | 可以做什么 |
| --- | --- |
| Web Hub | 登录后从 `/#/shiloh` 对话，查看记忆、目标进展、简报和待审批操作。配置语音服务后可以用语音发起回合。 |
| QQ 私聊与群聊 | 通过 NapCat / OneBot v11 接入。配置主人的私聊可使用管家工具和审批，其余私聊及群聊使用公开信任域。群默认在被 @、引用或唤醒词点名时回复，可按群开启轻量自然参与，也可按需启用搬运、骰子或群治理等扩展。 |
| 配对设备 | ServerOps 节点、Windows PC 与桌面伴侣、Home Assistant 智能家居桥接按设备能力接入。主人可调用已授权的设备工具、委派跨设备任务，并在配对桌面伴侣中发起对话或处理审批。 |

## 本地首次启动

使用 Node.js 22.15 或更新版本。安装根工程和控制台依赖后执行

```sh
npm run backend:build
npm run console:build
node scripts/start-agent.mjs --init-standard
node scripts/start-agent.mjs --check
npm run agent:start
```

打开 [本地控制台](http://127.0.0.1:8787) 并立即创建主人账号。初始化只创建不存在的 `config/agent-config.sqlite`，首次设置仅允许回环监听。默认使用 `standard` 装配，支持无模型、无渠道、无 Redis 的设备管理和管家设置。模型功能须先在控制台配置渠道。请在受信任的单用户环境完成初始化，Windows 须使用仅主人、服务账户和受信任管理员可访问的本地 NTFS 目录。

已有配置直接启动，含旧渠道连接的 v1 配置自动按 `legacy-compatible` 运行。旧渠道仍使用原有 Redis 租约、队列和凭据。主人身份、迁移边界与恢复流程见 [R1 说明](docs/delivery/STANDARD.md)。[独立宿主配置](docs/architecture/agent-bindings.md#独立-qq-宿主) · [控制台使用说明](console/README.md)

在「模型与工具 → AI 模型渠道」中可以直接填写 API Key 或引用环境变量，并按权重分配请求。保存后重启服务生效。[模型配置与密钥备份](console/README.md#独立-core-模型配置) · [Agent 工作流审计](docs/audits/agent-workflow-2026-12-19.md)

## 记忆、审批与管家后台

- **三层 SQLite 存储**保存工作会话及滚动摘要、长期记忆、承诺及延迟任务。长期记忆支持 FTS5 关键词检索，配置向量服务后可混合语义召回。记忆整理按范围保留可核验的消息归属，并遵守遗忘记录。
- **L0 / L1 / L2 风险分级**约束只读查询、安全写入和须主人确认的操作。审批结果随原会话记录，执行结果待确认时须先核实。模型工具和渠道使用各自的身份及授权范围。
- **自主管家**可按设置追踪目标、汇总近一周的执行证据与记忆健康情况，并在主人设定的时段发送晨报或晚间复盘。目标追踪、周度自省和简报的后台调度默认关闭。
- **Turn Trace** 在本地保留有界的回合状态、工具耗时和召回指标。`npm run backend:build` 后可运行 `npm run eval:v2`，使用合成模型和工具的离线用例检查 v2 的关键回归。生产部署、真实模型及渠道验收状态见项目进展页。[项目进展与验证记录](docs/project-status.md)

[v2 架构图谱](docs/architecture/shiloh-v2-agent-architecture.md) · [运行规则](RULES.md) · [安全基线与数据出机](docs/SECURITY_BASELINE.md)

## 开发验证

本地可用 `npm run test:portable` 运行便携测试。完整门禁、环境依赖及单文件执行命令见测试说明。[后端测试](docs/testing.md)

## 历史兼容

已有 TRSS-Yunzai 环境可查阅插件绑定、命令和数据迁移说明。旧仿真栈在独立 v2 宿主默认退役，兼容入口和历史操作规则见相关文档。[Yunzai 插件绑定](docs/architecture/agent-bindings.md#yunzai-插件中的绑定) · [插件命令](docs/commands.md) · [Yunzai 到独立 Core 的迁移核对](docs/architecture/legacy-core-migration.md)

## 致谢与许可

希洛最初来自 Cat-bl 的 shiloh-plugin。感谢上游提供 Yunzai 插件结构和初始功能。项目采用 MIT 许可证。[许可全文](LICENSE)
