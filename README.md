<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/hespera/hespera-wordmark-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/hespera/hespera-wordmark-light.svg" />
    <img alt="Hespera" src="./docs/assets/hespera/hespera-wordmark-dark.svg" width="380" />
  </picture>
</p>

# Hespera

[English](README.en.md)

**Hespera** 是可独立部署的 AI 管家和 QQ 群聊伙伴。她用同一个 `AgentKernel` 在 Web Hub、QQ 私聊和群聊、配对设备间处理对话、记忆、提醒和工具任务。

## 安装与部署

使用 Node.js 24 或更新版本运行跨平台安装器。准备发布归档、签名 SHA-256 文件、独立获取的 Ed25519 公钥及预填充的 npm 缓存。在已停止的 Hub 上升级，并将配置库和数据保存在发布目录之外。

```sh
bash install.sh --prefix "./shiloh-install" --offline-package ./shiloh-release.tar.gz \
  --public-key ./shiloh-release.pub --npm-cache ./offline-npm-cache --dry-run
```

核对预览后移除 `--dry-run`。Windows 可在 PowerShell 5.1 或 PowerShell 7 使用同样的长选项。

```powershell
powershell -File .\install.ps1 --prefix "$env:LOCALAPPDATA\Hespera" --offline-package .\shiloh-release.tar.gz --public-key .\shiloh-release.pub --npm-cache .\offline-npm-cache
```

安装器也支持 HTTPS 镜像、原子切换和回滚。使用 `--current` 查找活动发布目录，然后从该目录执行 `node scripts/start-agent.mjs --config <配置库路径>`。新装先运行同一命令并加上 `--init-standard`。[安装参数、签名格式和回滚](docs/deployment/install.md)

单 Hub 容器使用 SQLite WAL 和独立持久卷，默认将宿主机端口绑定至回环。第一次设置使用短效一次性票据。Docker 和 Tauri 的外部环境验证状态见开发指南。[Docker 部署](docs/deployment/container.md) · [开发与贡献](CONTRIBUTING.md)

## 从哪里使用

| 入口 | 可以做什么 |
| --- | --- |
| Web Hub | 登录后从智能工作台对话，使用任务中心处理审批，在实时会话中查看正在运行的工作流。支持原生会话的宿主还可观看已授权的设备会话。配置语音服务后可以用语音发起回合。 |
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

在「模型集成」中分别管理官方订阅账号和 API 密钥池。官方 CLI 的登录凭据保留在设备上。API 密钥池通过 Hub 环境变量引用密钥，并可为推理、编码、视觉或压缩选择默认通道。旧配置仍可按原流程维护。[模型配置与密钥备份](console/README.md#独立-core-模型配置) · [Agent 工作流审计](docs/audits/agent-workflow-2026-12-19.md)

标准宿主按 UTC 自然日计算模型调用量，北京时间每天 08:00 重置。共享池与每人默认各 1,000 次，可分别通过 `SHILOH_MODEL_CALL_BUDGET` 和 `SHILOH_PERSONAL_MODEL_CALL_BUDGET` 调整。共享模型同时占用两项额度，私有模型只占用个人额度。「模型集成」显示已用、冻结、剩余次数和下次重置时间。

## 记忆、审批与管家后台

- **三层 SQLite 存储**保存工作会话及滚动摘要、长期记忆、承诺及延迟任务。长期记忆支持 FTS5 关键词检索，配置向量服务后可混合语义召回。记忆整理按范围保留可核验的消息归属，并遵守遗忘记录。
- **L0 / L1 / L2 风险分级**约束只读查询、安全写入和须主人确认的操作。审批结果随原会话记录，执行结果待确认时须先核实。模型工具和渠道使用各自的身份及授权范围。
- **自主管家**可按设置追踪目标、汇总近一周的执行证据与记忆健康情况，并在主人设定的时段发送晨报或晚间复盘。目标追踪、周度自省和简报的后台调度默认关闭。
- **Turn Trace** 在本地保留有界的回合状态、工具耗时和召回指标。`npm run backend:build` 后可运行 `npm run eval:v2`，使用合成模型和工具的离线用例检查 v2 的关键回归。生产部署、真实模型及渠道验收状态见项目进展页。[项目进展与验证记录](docs/project-status.md)

[v2 架构图谱](docs/architecture/shiloh-v2-agent-architecture.md) · [运行规则](RULES.md) · [安全基线与数据出机](docs/SECURITY_BASELINE.md)

## 主人工作流

- 智能工作台将会话归属到角色，每条会话可选择一台设备作为焦点。任务中心集中显示任务、待审批操作和自动触发规则。
- 标准宿主从任务中心创建工作流或业务任务。支持原生会话的宿主还可观看设备上的 CLI，并在获得授权后远程发起回合。断开观看会保留该轮执行状态。
- 在任务中心修改已确认的自动化工作流后，请核对新版本并重新确认。遇到「结果待核验」，先核对设备记录。确认未执行会退还冻结预算。设备重连后若已返回成功回执，请在运行停止或超时后选择「确认已执行并结算」。两种核验都会释放写锁，已停止或超时的运行不会继续。
- 空闲额度规则可在已配置的官方订阅窗口临近重置且余量充足时执行只读任务。待审经验由主人决定是否入库。后台主动通知默认静默。
- 新渠道通过宿主验证的适配器接入。可参考 QQ 和示例插件。

[架构、接口与调用示例](docs/architecture/phase2.md) · [渠道开发](docs/channels/README.md)

## 开发验证

本地可用 `npm run test:portable` 运行便携测试。完整门禁、环境依赖及单文件执行命令见测试说明。[后端测试](docs/testing.md) · [贡献指南](CONTRIBUTING.md)

## 历史兼容

已有 TRSS-Yunzai 环境可查阅插件绑定、命令和数据迁移说明。旧仿真栈在独立 v2 宿主默认退役，兼容入口和历史操作规则见相关文档。[Yunzai 插件绑定](docs/architecture/agent-bindings.md#yunzai-插件中的绑定) · [插件命令](docs/commands.md) · [Yunzai 到独立 Core 的迁移核对](docs/architecture/legacy-core-migration.md)

## 致谢与许可

Hespera 最初来自 Cat-bl 的 shiloh-plugin。感谢上游提供 Yunzai 插件结构和初始功能。项目采用 MIT 许可证。[许可全文](LICENSE)
