# Hespera v3.5 实施台账

适用基线为 `main @ aef07b08`。下表按本次实现和验收证据索引七个阶段、十四条工程契约。编号仅供工程复核。执行计数、暂缺环境和复验命令见 [交付报告](PHASE35-DELIVERY.md)，数据库切换见 [迁移矩阵](MIGRATION-MATRIX.md)。

## 七阶段变更范围

| 阶段 | 合流内容 | 核心文件与验收 |
| --- | --- | --- |
| **P3.5-1** 共享契约与升级 | 泳道图、运行计划、owner 作用域记录、设备协议、主库四次追加、恢复冻结 | `packages/core/contracts/workflows.ts`、`packages/core/storage-sql/sql/infrastructure/{migrations,platformRecords}.ts`、`protocol/v2/schema.json`。验证类型、边界、协议生成与迁移回放 |
| **P3.5-2** 标准宿主 | 接入声明式插件和钉选、节点操作与传输、管家、自动化、报表、搜索和图片计量 | `apps/server/bootstrap/platformHub.ts`、`platformServices.ts`、`standaloneStandardHost.ts` 及领域服务。隔离宿主、平台安全和新增领域测试 |
| **P3.5-3** 控制台 | 三段侧栏、权限浮层、指挥栏、工作台草稿、泳道头和节点、项目及审批入口 | `packages/console/src/components/{AppShell,ConsoleSidebar}.vue`、`domains/tasks/workflow/`、`domains/workspace/ProjectsPage.vue`。双语、公开文案、组件测试与 Chrome |
| **P3.5-4** 调度与总控 | 不可变版本、按次重绑、同列会话、审批、回环、预算、问题升级、子树与合并 | `packages/core/control-plane/workflows/infrastructure/{workflowGraph,workflowEngine}.ts`、`coordinatorBus.ts`、`platformPolicy.ts`。工作流测试及双页面审批竞态 |
| **P3.5-5** 多仓工作空间 | 绑定已有克隆、按需裸仓、独立分支、双锚点装配、合并、复用、清理与经验回流 | `apps/server/bootstrap/platformWorkspace*.ts`、`platformCli.ts`。真实本机合成 Git 仓、Windows 文件占用和 Chrome 双仓登记 |
| **P3.5-6** 桌面管家 | 协商与单设备授权、状态气泡、拖放、热键、皮肤、框选与预览 | `clients/desktop-tauri/`、`platformPet.ts`、`tests/p35Pet.test.js`。UI 构建测试、协议同源检查和回环设备测试，原生层待见证 |
| **P3.5-7** 集成与交付 | 回归、证据检查、截图、可重放补丁与独立验收范围 | `scripts/phase35-gates.mjs`、`scripts/verify-phase35-evidence.mjs`。按日志、构建清单和图片重新计算摘要 |

## 可执行契约

下表中的 `p35*.test.ts` 均在 `tests/typescript/`。浏览器脚本为 `tests/phase35WorkflowBrowser.mjs`。合成域名只作身份标识，Git 测试禁止远端协议。

| 编号 | 实现约束 | 复核证据 |
| --- | --- | --- |
| **P3.5-E1** 历史与隔离 | 保留 v27–v30 原始定义和三期清洗、演练逻辑。标准宿主只使用异步业务仓储，隔离运行时不装入 QQ 渠道 | `standard-runtime-dependency-check`、`test:boundaries`、历史摘要断言 |
| **P3.5-E2** 迁移与恢复 | 新表按租户和主人分区，状态更新检查修订号。重复应用无新增，拒绝未知版本，离线恢复不自动复用旧授权 | `phase35:migration-replay`、`tests/helpers/p3ServiceSql.mjs`、`tests/p3Recovery.test.js` |
| **P3.5-E3** 入口与语言 | 插件只有一处归口，侧栏只显示启用且可钉选的声明页。中英文、主题、导航与旧入口一起验证 | `publicJargon.ts`、`i18n:check`、`jargon:check`、`console:test`、浏览器可见文本检查 |
| **P3.5-E4** 宿主能力 | 插件能力取受限集合，节点写入绑定一次审批，未知结果单独对账。管家与自动化使用 SQL，搜索与图片工具按独立路由计量 | `p35Plugins.test.ts`、`p35Nodes.test.ts`、`p35Butler.test.ts`、`p35Tools.test.ts` |
| **P3.5-E5** 泳道主体 | v2 节点禁止私有模型、设备和角色覆写。旧图按主体转换。跨列换主体，改列头保留拓扑 | `validateGraph`、`effectiveNode`、`p35Workflow.test.ts`、浏览器跨列与换头 |
| **P3.5-E6** 草稿、版本与运行 | 模型只能提议受校验的步骤。运行绑定保存版本号与摘要，一次重绑进入运行快照。同请求不得重复启动 | `platformDrafts.ts`、`resolveExecutionPlan`、`p35Tools.test.ts`、浏览器工作台与指挥栏 |
| **P3.5-E7** 授权收紧 | 极速须主人在网页明确确认，运行、泳道、步骤只能收紧上层。审批复核步骤和版本，重复提交只生效一次 | `platformPolicy.ts`、`restrictMode`、`p35Workflow.test.ts`、双页面并发结果与设备挑战 |
| **P3.5-E8** 交接与循环 | 续会话绑定执行主体、权限、配置和工作区。跨列交接不带原生会话标识，干净步骤隔离。步骤、时间、预算、循环上限始终生效 | `workflowEngine.ts`、`platformCli.ts`、`test:phase3`、浏览器折返路径 |
| **P3.5-E9** 动态派单 | 进程内工具只接受当前父租约的一次调用，重验目标泳道、工具和设备。并发、数量、预算均受限，子任务无再次派单权 | `coordinatorBus.ts`、`checkFence`、`p35Workflow.test.ts` |
| **P3.5-E10** 提问与合并 | 技术咨询先占预算，产品与越权决策升级主人。子任务记录独立保留，写入分支逐个审核，头部变化或冲突不覆盖成果 | `reserveConsultation`、`claimMerge`、`reviewSubtask`、`WorkflowRunTree.vue` |
| **P3.5-E11** 多仓身份 | 仅扫描批准目录，绑定校验 origin、目录身份与提交。拒绝目录别名、危险 Git 配置与错误双向注册。业务工作树不承载任务改动 | `platformWorkspaceGit.ts`、`p35Workspace.test.ts`、Chrome 双仓登记 |
| **P3.5-E12** 装配与回收 | 主机规则先装配，项目事实、个人经验和任务书分开处理。回流需复核。缓存复用受限，未知占用拒绝回收，脏清理需预览、复验并留档 | `platformWorkspaceAssets.ts`、`inspectSlot`、`previewCleanup`、`phase35:workspace` |
| **P3.5-E13** 设备与附件 | 协议从同一份定义生成。配对后另授桌宠控制权，按设备与请求校验挑战。传输限定目的端、大小、时效、摘要和一次性凭证 | `protocol:check`、`tests/p35Pet.test.js`、`p35Transfers.test.ts` |
| **P3.5-E14** 本机交互 | 皮肤只接受合规像素格式，限制帧数、尺寸和总像素。框选、实际截图与发送须前台交互。分开记录 UI、协议和原生见证 | `phase35:desktop`、`companionSkin.ts`、`screen.rs`、[桌面说明](../../clients/desktop-tauri/README.md) |

## 复核补丁

`reports/phase35-review-1.patch` 至 `reports/phase35-review-7.patch` 均相对于同一基线，按阶段累计文件范围，便于复核共享文件的最终内容。它们包含跨阶段引用，前六份未单独做构建验收，不能依次叠加应用。第七份与 `reports/phase35-workspace.patch` 覆盖最终文件集。日志、依赖目录、临时仓和构建目录不入补丁。
