# Hespera v2.4 交付账本

[D1–D22、R0 和 E1–E32 逐项验收索引与复验命令](ACCEPTANCE.md) · [上游许可](UPSTREAM-LICENSES.md) · [恢复](RECOVERY.md) · [安全基线](../SECURITY_BASELINE.md)

基线 `main` · `d2227a538f5185075d7354636c10b716dc8df396`

演进分支 `feat/shiloh-platform-r0-r9`。仅在本地实施与验证。原工作区的 Git 元数据只读，使用从该基线导出的完整本地 bundle 创建独立仓库。无远程配置。工具链为 Windows、Node 24.14.0、npm 11.9.0 和 TypeScript 5.9.3。

每一行的数字分别列出通过、失败、跳过。测试进程退出码必须为 0。环境条件不满足的用例单列。阶段提交先用唯一提交主题定位，下一次更新回填实际 SHA，避免要求 Git 提交包含自身哈希。

## R0 · 执行与恢复安全

提交 `80e83023239dec79e0fbf6c4a2d5631278d4eb4c` · `fix(r0): isolate execution authority and freeze uncertain outcomes`。覆盖 R0、E18、E25、E13 的恢复要求、E16 的宿主撤销和遗忘、E3 的审批领取事务、D18 与 4.4 的首批必过集。

在原始基线的编译副本上使用内存 SQLite 和本地合成流复现四项缺陷。日程轮询将已批准的动作记为完成，主体遗忘将执行中和待核实的动作都覆盖为取消，两个含错误的流产生成功结束标记，同一批次的两台设备只剩后授权的一台。

| 修复 | 生产路径与新增测试 |
| --- | --- |
| 领取 | `commitmentRouting`、`sqliteMigrations` v9、`sqliteCommitmentStore`、`agentKernel`、事件总线、两个独立工作器、主人桥与设备适配器。按生产者和风险分类，批准与领取按版本原子写入。未开始的过期审批须重新确认，已开始且无回执的执行冻结。事件通知消费前复核规则。见 `r0CommitmentSafety`。 |
| 结算 | `sqliteUnifiedStorage` 与承诺存储共享事务内擦除逻辑。普通结算不接受待核实记录。独立 `reconcile` 仅接收确定终态、预期版本、核实人、来源和证据摘要。遗忘清除正文与回传结果，保留必要的关联与证明。 |
| 模型 | `sseStreamParser`、`openaiStreamingProvider`、`standaloneModelPool`、`agentKernel`。流错误不可逆，拒绝损坏和未完成的流。首轮兼容重试和一次 429 换号共用最多四个物理请求及同一期限，默认 120 秒。首个有效分片后、工具轮和审批续跑禁止透明重试。见 `r0Streaming`、`agentKernel`。 |
| 租约 | `sqliteRemoteOpsStore`、`taskLeasePolicy`、`remoteOpsTools`、内核与设备网关。旧调用按设备隔离，父任务下另需独立子任务、执行主体、设备、工作区和代次。见 `r0DeviceLease`、`remoteOpsAndTaskLease`。 |
| 恢复 | `scripts/core-recovery.mjs`、设备存储与 OTA、[停机流程](RECOVERY.md)。配置、持久状态和恢复材料按清单校验。恢复到全新目录，撤销注册和租约，冻结未核实工作，隔离旧 Redis 和游戏发送授权。见 `r0Recovery`。 |

| 实跑命令 | 结果 |
| --- | --- |
| `npm run backend:typecheck` | 两个 TypeScript 工程通过 |
| `npm run test:boundaries` | 通过 |
| `npm run test:must-pass` | 53 / 0 / 1，5 个文件。Redis RDB 的附加环境测试缺少官方校验器 |
| `node --test --test-name-pattern="snapshot revision" tests/turtleSoupConsole.test.js` | 1 / 0 / 0。首轮全量出现 Windows 备份复制临时锁，单独复跑通过。对测试中的外部写入增加限时 EBUSY 重试，保留写成功、409 和文件原文三项检查 |
| `npm run test:portable` | 5,945 / 0 / 19，共 592 个测试文件。17 项需具备进程总内存隔离的 JS 运行器，1 项需文件符号链接权限，1 项需 Redis 官方校验器 |
| `node --input-type=module` 本地恢复复核 | 用生产配置、凭据封装和统一存储 API 写入合成资料，执行 backup、verify、restore 后用相同 API 在新目录回读。配置、合成密钥、记忆和任务冻结四项断言通过 |
| `git diff --cached --check` | 通过 |

限制与操作选择：旧 v1 客户端无 `unknown` 枚举，以未完结状态和“待核实”摘要显示，Hub 保留事实。离线快照要求所有写入者已停止，恢复后未决计划一并冻结，避免重放快照后的副作用。真实 Redis RDB、真实设备与外部模型未联机验收。未部署或推送。

## R1 · 无渠道启动与运行时解耦

提交 `7c22eef5f103b8fe3edfe081e2db9d793dce5838` · `refactor(r1): decouple host identity, local startup and butler schedules`。覆盖 D3、D4、D17 的管家基础、E2、E11、E12 权限维度、E17、E30 记忆与删除保护，延续 R0 恢复门禁。

- `standaloneAgentConfig`、`standaloneAgent`、`standaloneStandardHost` 与 `platformHostAuthority` 支持首次初始化、无模型/无渠道/无 Redis 启动，复用原认证、配置事务、设备和 Jarvis 服务。旧 v1 渠道配置自动兼容。租户、主人和主管家在首次运行时固定，不能通过调整业务设置更换数据目录归属。Node 最低版本统一为 22.15。
- `platformIdentity` 校验五项身份，定义执行上下文与驻场亲和性，计算六方策略和父授权交集，继承取消信号与时间上限并原子预扣宿主内预算。授权计算器本身不派发作业。
- `standaloneJarvisRuntime`、`quietHours`、内核、目标、简报与周期复盘使用独立调度。关闭拟人不再解析情绪标签或调用生活扩展。设备面板识别 R0 引入的待核实状态。
- SQLite v10 迁移存量公开记忆，隔离主人与会话范围。删除代次在持久化事务内复核。Windows 配置路径检查、模型密钥封装和操作日志覆盖冷启动。详见 [启动说明](STANDARD.md) 和 [安全基线](../SECURITY_BASELINE.md)。

| 实跑命令 | 结果 |
| --- | --- |
| `node scripts/start-agent.mjs --config <临时库> --init-standard`、同路径 `--check` | 2/0/0，输出 standard、Redis disabled、无渠道、拟人关闭 |
| `node --test tests/r1StandardHost.test.js tests/r1WindowsConfig.test.js tests/platformIdentity.test.js tests/r0Recovery.test.js` | 17/0/1，含真实 HTTP 设置主人、工作区、设备、首个模型配置保存和密钥未明文落盘，缺少 Redis 校验器 |
| `npm run backend:typecheck`、`npm run test:boundaries` | 两个 TS 工程和边界门禁通过 |
| `npm run console:check`、`npm run console:test`、`npm run console:build` | 类型与构建通过，39 个文件 505/0/0 |
| `npm run test:portable` | 596 文件，5,986 项，5,967/0/19。含本阶段新增身份、并发删除、迁移、管家与情绪标签测试 |

首轮完整回归捕获编译后源文件变更、旧版迁移列表断言和目录并发变更。固定源文件、补齐 v10 断言并仅允许同一目录身份的时间戳复核后全量通过。跳过条件与 R0 相同。旧配置使用合成配置和离线回归，未登录真实 QQ、钉钉或连接生产 Redis。Windows 依赖私有本地 NTFS ACL，Node 无法同步目录项，旧 YAML 原地事务保持 POSIX 限定。

## R2 · 执行权威、插件契约与设备 v2

提交 `fd3f19e1ef21c06fa08bf344417e53aa24b9cbd8` · `feat(r2): bind execution receipts to v2 devices and durable host contracts`。覆盖 D1、D2、D7 的设备通信基础、D12，E1、E3、E7、E11、E16、E18、E20、E21 的执行与证据基础，E28 的投递去重。

- SQLite v11 在同库引入 `execution_tasks`、`execution_approvals`、`executions`、`execution_leases`、`execution_receipts`，复用承诺 ID。审批决定、派发与租约同事务，子任务绑定当前父执行及预算。终态证据不可更新或删除。宿主启动恢复、租约到期检查和离线还原均覆盖 v11。
- 两种装配均接入 `standaloneDeviceV2`。协议 v1 文件无变更。独立 `/ws/devices/v2` 验证令牌摘要、设备与风险目录，发送前校验命令摘要并原子启动，重复回执幂等。TS/Rust 由同一 Schema 生成。详见 [设备协议](DEVICE-V2.md)。
- `sqliteEventDeliveryStore` 和事件总线持久化去重摘要与结果。跨连接、重启、延迟、不同租户及部分失败经过验证。证据仅经宿主明确授权后读写、出机或备份。另有 `read_artifact` 分页工具和内核单轮模型数据通道。普通对话和未授予证据权限的装配不暴露该工具。
- `pluginSdk` 冻结生命周期和能力端口，`sqlitePluginStorage` 固定命名空间、配额与版本墓碑。静态门禁覆盖 TS 路径映射、类型、重导出、动态导入、循环依赖与 Vue 脚本。拆出底层类型与校验函数，清除首次扫描发现的 22 条旧回边。

| 实跑命令 | 结果 |
| --- | --- |
| `npm run backend:typecheck` | 两个 TS 工程通过 |
| `npm run test:boundaries` | 依赖图通过，6/0/0，含 `npm run protocol:check` 生成一致性 |
| `npm run scan:domain` | 621 行词汇线索，仅作审查参考 |
| `npm run test:r2` | 12 文件，106 项，105/0/1。含回环真实 WebSocket、9 例有效与 19 例无效协议样本、旧节点、SQLite 副本恢复、证据隔离及权限撤销。缺 Redis 校验器 |
| `node --test tests/r0Recovery.test.js tests/r1StandardHost.test.js` | 源码模式 7/0/1，原库保留排除证据，快照字节中不含对应正文 |
| `npm run test:portable` | 603 文件，6,017 项，5,998/0/19，跳过条件与 R0 相同 |

本机无 Cargo 和 rustc，未在 Rust 运行时执行共享契约单测。已实测 TypeScript 解析、生成物一致性与本机回环双协议。v2 作业流按序校验，不作为终态证据。入网确认、设备端进程和 CLI 作业按后续阶段接入。

## R3 · 插件与场景治理

提交 `577d13162b284af89cc2232e6ed07924fec9a1c4` · `feat(r3): govern built-in plugins and locked scene packs through one host`。对应 D2、D3、D17、E10、E16、E17、E19。

- `pluginHost.ts` 与 `standalonePlugins.ts` 负责八阶段生命周期、能力注册、失败回滚、撤权与出站复核。QQ 垂直工具、拟人伴侣、QQ、钉钉与语音实现按此顺序迁至插件目录，旧入口保留转发。标准装配默认关闭这些插件。SQLite v12 保存有限的技术审计。
- `scenePack.ts` 将场景校验成宿主可识别的插件，经同一 WorkDispatcher 和权限检查调用已批准工具。禁执行脚本，漂移停止。内置 `inspection.count` 只读统计在线设备和待核实执行。控制台“插件”页从服务端获取清单并用五类白名单组件渲染。
- 本轮只给主人显式触发的内置统计授权自动放行，其他场景创建审批请求后等待。没有动态加载第三方 JS 或自行安装 MCP 的接口。同进程插件需要同仓代码审查。插件管理不改变已有数据的保留和删除权限。

| 实跑命令 | 结果 |
| --- | --- |
| `npm run backend:typecheck` | 两个 TS 工程通过 |
| `npm run test:boundaries` | 静态分析、6/0/0 反向与正向测试及协议生成一致性通过 |
| `npm run test:r3` | 13 文件，100 项，99/0/1，缺 Redis 校验器。含真实 HTTP 巡检、撤权、停用、遗忘、回执、锁漂移、渠道与告警兼容 |
| `npm run console:check`、`npm run console:test`、`npm run console:build` | 类型与构建通过，40 文件 515/0/0 |
| `npm run test:portable` | 606 文件，6,035 项，6,016/0/19，跳过条件与 R0 相同 |

[插件使用与复核](PLUGINS.md)。

## R4 · 工作区与离线评测

提交 `fc163c78360f055303ab36186b04c8ee4fc1edde` · `refactor(r4): split workspaces and enforce repeatable offline release gates`。对应 D1、D2、D3、D18 的离线门禁，E1、E13 的发布恢复、E14、4.4。

- 实际后端源码分布到 SDK、五个核心内部层、服务端装配和六个官方插件。控制台迁至 `packages/console`，保留 `console/frontend/dist` 发布目录。现有 C# 伴侣在 `clients/windows-companion`。根锁文件用仓库内两份原锁文件合并，再经离线 npm 校验。
- `workspace-layout.mjs` 与 `emit-backend.mjs` 映射旧入口，验证输出无冲突并重写 JS 与声明的静态路径。边界规则覆盖物理目录、旧本地加载器的固定源码、类型、别名、计算导入与循环。单独的工作树副本用于提交前发布校验，禁止将其安装或发布。部署计划只做本地 dry-run。详见 [工作区与复验](WORKSPACES.md)。
- 离线评测对每个场景和安全项重复独立运行三次，绑定提交、源码及模型、规则、Prompt、场景和工具摘要。任何必过项失败均否决，平台 CI 保留完整后端测试清单及制品复验。

| 实跑命令 | 结果 |
| --- | --- |
| `npm install --package-lock-only --offline --ignore-scripts --no-audit --no-fund` | 成功。原依赖 got、abbrev、nopt 对当前 Node 有引擎警告 |
| `npm run backend:typecheck`、`npm run backend:build` | 两工程通过，1,101 个 TS 源对应 3,303 个输出 |
| `npm run test:boundaries` | 图检查、6/0/0 和协议生成校验通过 |
| `npm run test:r4` | 7 文件 46/0/0，含源码映射、篡改、审批红线、安装、回滚与离线部署计划 |
| `npm run console:check`、`npm run console:test`、`npm run console:build` | 两项构建检查通过，40 文件 515/0/0 |
| `node tests/consoleFrontendSmoke.mjs` | 本机 Chrome 回环，1440、736、320 三种宽度分别跑明暗主题及交互，每种宽度 113 项通过，合计 339 |
| `node scripts/pack-agent.mjs` | 离线生成独立 Agent 和 Node OTA 包，包内清单与启动守卫校验通过 |
| `npm run eval:v2` | 8 个计分场景 24/24，4 个必过项 12/12。pass@3 与 pass^3 均为 1，未触发否决 |
| `npm run release:verify` | 本地临时制品校验通过，校验后自动删除 |
| `node --test --test-timeout=60000 --test-concurrency=2 tests/agentModrinthCardRenderer.test.js tests/agentMindMapRenderer.test.js tests/agentTextImageRenderer.test.js tests/textImageDocument.browser.test.js` | 4 份真实浏览器和合成夹具测试，63/0/0 |
| `npm run test:portable` | 由阶段命令调用，609 文件，6,046 项，6,027/0/19，跳过项同 R0 |
| `npm run verify:phase` | 本机实际后端 613 文件，6,090/0/19，另有 209 个已声明缺失环境的文件未运行。前端 515/0/0，含类型、构建、迁移报告和离线评测 |

本机 Windows 阶段命令按 `tests/suites/environment.json` 列出缺失能力与对应文件，包括 POSIX、Redis、符号链接、Info-ZIP、其他操作系统及已安装包。完整 CI 与原始 `npm test` 保留全清单，未在本机证明跨平台全清单通过。Chrome 与 Edge 的 GPU 子进程在当前受限身份下被拒绝访问。第一次阶段运行发生浏览器超时和一处旧构建提示断言失败。修正提示并在本地合成离线页面测试显式用 `SHILOH_TEST_ISOLATED_WINDOWS=1` 及本地 Chrome 路径，关闭这些夹具的浏览器内层沙箱。生产与 CI 的渲染器参数未变，须由 CI 在有原生浏览器沙箱的环境下复测。未执行任何真实部署或远程请求。

## R5 · 设备接入、桌面工程与发行校验

提交 `f643d5d21c9f4161f0810145bfc5dbac1206e0c4` · `feat(r5): enroll owner-confirmed devices and ship the Tauri companion with release verification`。覆盖 D8–D14、E4、E5、E7、E8、E12 的本地边界、E13、E16、E18。保留两种旧端。

- `apps/server/bootstrap/deviceEnrollment.ts`、两种宿主装配、协议 v2、SQLite v13 与恢复脚本分离逻辑自节点和实机。新增主人邀请和审批界面、一次性登记、撤权断连、设备端摘要校验、受限 Linux `scripts/host-agent.mjs`。原生采集端的游标以持久确认推进，消费方与回执同事务。R5 未接入会话消费者的宿主不会派发正文采集。
- `clients/desktop-tauri` 包含 Tauri 2 工程、证书与本机密钥库、托盘、热键、透明窗、按需截图和剪贴板、受控采集、固定 CLI 程序与本地作业授权、异常恢复、重连和不可变更新校验。Vue 端含两套内置皮肤、有限 JSON 声明导入、本地剪贴栏、离线微工具与登记状态。发行流程、渠道和校验参见 [设备接入](DESKTOP.md) 与 [发行检查](DESKTOP-RELEASE.md)。
- 本机未安装 `rustc` 和 `cargo`，未运行 `cargo build` 或 `cargo test`。本地只核验了静态契约与 TS 共享样本。13 项原生单测和 2 项生成协议测试待三端 CI 运行。尚无 Cargo.lock，首次可信构建后须核对并固定解析结果。无真实签名、打包、安装、原生深链接、系统凭据库、托盘、屏幕录制、系统热键及跨机 TLS 运行证明。Linux 的私有目录权限需原机测试。macOS 和 Linux 系统未提供剪贴板来源时使用 Unknown。实际官方 CLI 和登录环境待实测。发行工作流只上传 Actions 制品，不自动发布或安装。
- 桌面前端离线安装时 `ws@8.22.0` 镜像未命中，使用本地已装控制台依赖的忽略目录联接完成测试与构建，保留独立锁文件。首次完整门禁在 MindMap 的浏览器断言通过后子进程未退出，停止该次测试。相同四个文件两路并发独立复验 63/0/0，Windows 阶段附加浏览器套件的并发上限调整为 2。与 R4 相同的浏览器隔离条件和环境缺项仍适用。

| 实跑命令 | 结果 |
| --- | --- |
| `npm run backend:typecheck`、`npm run test:boundaries` | 类型通过，边界反例及正例 6/0/0，生成文件一致 |
| `node --test tests/r5Enrollment.test.js`、编译后 `node --test .build-5w/tests/typescript/r5Window.test.js` | 回环首次确认、受限预授权及完整窗口持久回执共 3/0/0 |
| `node --test tests/r5Desktop.test.js tests/r5Signing.test.js tests/r5Headless.test.js` | 18/0/0，含真实 Ed25519 校验、本地 HTTP 与 WebSocket |
| `clients/desktop-tauri/ui` 中的 `npm run typecheck`、`npm test`、`npm run build` | 类型和生产构建通过，2 文件 21/0/0 |
| `node clients/desktop-tauri/smoke.mjs` | 实际生产构建 360×450、430×620、780×800，通过三个窗口尺寸的离线交互和外发检查 |
| `node tests/hubConsoleSmoke.mjs` | 实际标准 Hub 与生产控制台使用 Chrome 进行签发、核对和批准，1300、736、360 三种宽度通过 |

第二次全量运行提高 portable 并发时，两个独立宿主夹具在 Windows 上触发配置路径有效性检查。系统临时目录祖先在本机不能 realpath。为冷启动夹具指定独立 `SHILOH_TEST_PRIVATE_ROOT`，与并发根目录内的文件增删隔离，未改变生产权限检查或放宽凭据要求。两份夹具源码复跑 6/0/0。

| 最终复验 | 结果 |
| --- | --- |
| `npm run test:portable` | 614 文件，6,067 项，6,048/0/19。新增的过期与反代组合用例在后续专项执行 |
| `npm run verify:phase` | 通过。含类型、边界、协议、控制台构建与检查、迁移报告和离线评测。可运行的后端 618 文件 6,111/0/19，另 209 文件受环境限制。控制台 41 文件 519/0/0 |
| `node --test tests/r5Enrollment.test.js` | 3/0/0，覆盖过期、冒用 Host、可信代理和重复领取 |
| `npm run test:r5` | 9 文件，39/0/1，跳过缺 Redis 校验器的恢复用例 |
| `npm run eval:v2` | 8 个场景 24/24，4 个必过项 12/12。pass@3 与 pass^3 均为 1 |
| `npm run release:verify` | 提交前独立本地工作树制品校验通过，未触碰远程或生产 |

## R6 · 会话中心与受控订阅作业

提交 `71c0a285a8fef5778714168819649ba778c291bb` · `feat(r6): govern external sessions and receipt-backed CLI jobs in Task Center`。覆盖 D5、D7、D15–D17、E2、E3、E6、E9、E12、E13、E20、E30。上游项目来源和许可核验见 [许可证台账](UPSTREAM-LICENSES.md)。

- SQLite v14 增加独立会话投影、内容授权、游标、作业意图、执行原因与三域写锁。默认仅记录统计，内容入库和发送给模型分别授权。撤权与旧代次阻断、档案绑定、轮转和恢复在存储层核验。晨报、手动归档、真实执行状态各自保存。
- `standaloneWorkDispatcher.ts` 将主人委派、审批、并发调度、幂等执行、取消与只读核实接到同一执行库。旧跨设备对话无回执时保存 unknown。兼容 v1 的任务进度为 running，显示待核实。控制台 `/tasks` 展示会话、权限与执行记录。
- [本机配置](SESSION-HUB.md) 说明官方 Codex 只读续聊边界。实测本机 `codex-cli 0.180.0-alpha.5.1` 的版本和帮助，未访问任何真实账户。完整闭环用隔离合成 CLI 子进程、真实 SQLite 与控制台验证。实际订阅登录、续聊、执行节点的 OS 只读和网络隔离仍需实机复验。Windows 不能保证终止整个后代进程树，无法确认即冻结，绝不靠自动重试解决。未运行 Rust 构建。

首轮专项发现跨设备重复请求提示不一致，首轮全量回归中有三项依赖模型完成文本的旧断言。统一未知提示后把旧伴侣协议、离线场景和真实存储的核验一并加入 R6 专项。第二轮出现定时测试超时，改由三项服务自身的 waitForIdle 同步后逐项检查结果。远端作业占用并发名额直到收到回执、取消或过期，补测同档案排队与取消后冻结。

| 实跑命令 | 结果 |
| --- | --- |
| `npm run test:r6` | 16 文件 97/0/1，跳过 Redis 校验器用例。含旧伴侣、跨设备、离线场景、任务与恢复回归 |
| `node tests/hubConsoleSmoke.mjs` | 回环标准宿主、Chrome 认证、入网审批、任务中心和本机发现控件，三种宽度通过 |
| `npm run eval:v2` | 场景 24/24，安全 12/12，pass@3 与 pass^3 均为 1 |
| `node --test --test-name-pattern="standalone butler runs each enabled schedule" …/phase3RuntimeWiring.test.js` | 5 次，两种装配合计 10/0/0 |
| `npm run verify:phase` | 通过。含 backend:typecheck、test:boundaries 6/0/0 与协议校验、console:build/check/test 42 文件 524/0/0、test:portable 619 文件 6,068/0/19、附加 Chrome 4 文件 63/0/0，合计后端 623 文件 6,131/0/19。另 209 文件需要其他环境。迁移报告和离线评测通过 |
| `npm run release:verify` | 通过，提交前本地工作树制品校验 |

## R7a · 双轨路由与共享配额

提交 `d3e9dae891be57e345250866f7e86cb48ff98ae5` · `feat(r7a): route guarded model streams and reserve shared subscription quotas`。覆盖 D5、D6、D8、E13、E15、E24–E26 与 E30 的切号边界。版本溯源见 [上游台账](UPSTREAM-LICENSES.md)，计量语义和配置见 [QUOTAS.md](QUOTAS.md)。

- `standaloneModelPool.ts` 与内核按真实会话或 Agent 选择粘性路由，共享请求计数和超时。控制台更改 URL 清除旧密钥引用与草稿。环境变量在使用时读取。原有两项 UI 用例隐含了编辑地址后继续使用旧密钥的假设，已改验显式重填及保留未改动渠道。
- SQLite v15 中，`sqliteQuotaLedger.ts` 按租户、主人、供应商、共享主体、模型组、窗口类别及具体窗口预留与对账。`standaloneQuota.ts` 接入主对话 HTTP、版本化档案和任务中心。CLI 预留进审批事务，结算跟随执行状态，跨设备共享额度，未知结果不释放。经主机配置且确认累计语义的 API 请求头才会计入官方值。
- `profile.rs` 上报 Windows 进程与专用配置状态，托盘本地确认后才允许三阶段更新通知偏好。其他平台未知即拒绝写入。未假设任何 CLI 支持多开、登录目录隔离或自动切换原生账号。可路由的 API 后端支持自动改选，订阅作业仅在独立核准的设备和档案中按短板额度择优，改变主体需新审批。本机原生 Codex 限一个登录档案。
- 未连接真实供应商和账号。官方限额和窗口、设备隔离策略及 agy 使用许可需实测。无 Rust，未执行原生编译、测试、Windows 进程检测或托盘确认。

| 实跑命令 | 结果 |
| --- | --- |
| `npm run test:r7a` | 12 文件，62/0/1，跳过 Redis 校验器。包括独立 SQLite 连接并发预留、旧窗口、断网、切号、回执、撤权 |
| `npm run backend:typecheck`、`npm run console:check`、`npm run console:test` | 类型检查通过，控制台 42 文件 524/0/0 |
| `node tests/hubConsoleSmoke.mjs` | 已认证标准 Hub 的 Chrome 实测通过，含窄屏任务中心额度面板 |
| `node --test tests/r7aProfile.test.js tests/r5Desktop.test.js` | 10/0/0，限原生接口静态核对 |
| `npm run eval:v2`、`npm run release:verify` | 离线场景 24/24，必过项 12/12，pass@3 与 pass^3 都为 1。提交前工作树制品通过 |
| `node --test --test-concurrency=1 tests/agentMindMapRenderer.test.js tests/agentModrinthCardRenderer.test.js tests/agentTextImageRenderer.test.js tests/textImageDocument.browser.test.js` | 63/0/0，23.3 秒退出。首轮阶段门禁曾在 63 项断言后有两个测试工作进程未退出，终止受影响的本轮子进程后该轮按失败处理。Windows 离线夹具改为独立调试管道并禁用崩溃报告，附加浏览器测试串行运行。未改变产品、CI 或 portable 套件 |
| `npm run verify:phase` | 复跑通过。类型、边界 6/0/0、协议生成、控制台构建/检查/测试 42 文件 524/0/0、迁移与离线评测通过。test:portable 624 文件 6,090/0/19，另 Chrome 4 文件 63/0/0。后端合计 6,153/0/19，环境限制 209 文件。独立 eval 与 release:verify 同步复跑通过 |

## R7b · 文件互传与跨端剪贴板

提交 `204dfbd6424a9f317db5b0b17b762853ff32a641` · `feat(r7b): isolate ticketed local file transfers and consent-based clipboard sync`。覆盖 D11、D20、E4、E11、E12、E16、E27、E30。协议、存储与部署详见 [本机互传](TRANSFERS.md) 和 [设备剪贴板](CLIPBOARD.md)。

- `standaloneTransfers.ts`、`localObjectStore.ts`、`clipboardStore.ts` 仅开放设备授权或同源主人认证。随机对象 ID、一次性单设备票、逐段校验、限额预留、原子发布、TTL 与删除清理。临时正文、索引、缓存、缩略图和上传中间态独立存放，默认不入核心备份。SQLite v16 仅记录所有者清理代次。遗忘事务提交后同步清理，重启或下次读取前补偿。
- `TransferPanel.vue` 在浏览器主动打开后读取。文件使用独立 HTTP，满足非回环 TLS 要求。原生 `clipboard_sync.rs` 和 Vue `ClipboardSync.vue` 仅在同意后传输文本。来源、去重、回放防环和离线墓碑与 AI、记忆、插件权限隔离。初始 IPC 测试清单缺少新组件和命令，已扩展解析实际 Vue/原生签名及 ACL，复跑 8/0/0。
- 私有目录需由单 Hub 独占。Windows 检查目录链及句柄身份，不能替代 OS 目录权限。过滤器无法识别全部秘密。设备端每次启动重新授权自动同步，未知来源仅允许手动，快捷键作用于剪贴板窗口。长期去重摘要最多 131072 个，超限拒收。未操作真实剪贴板或账户，未运行 cargo 和实机托盘。

| 实跑命令 | 结果 |
| --- | --- |
| `npm run verify:phase` | 通过。类型、边界 6/0/0、协议、迁移及离线评测均通过。test:portable 628 文件 6,105/0/19，附加 Chrome 4 文件 63/0/0，合计 6,168/0/19，另 209 文件受环境限制。控制台构建、检查、测试 42 文件 524/0/0 |
| `npm --prefix clients/desktop-tauri/ui run typecheck`、`test`、`build` | 全通过，3 文件 24/0/0 |
| `node tests/hubConsoleSmoke.mjs` | 真实本机 Hub 和 Chrome 通过，含上传文件、发送文本、HTML 转义和收起清空视图 |
| `npm run test:r7b` | 8 文件，32/0/1，跳过 Redis 校验器，含独立 HTTP、回放、备份排除与撤权。最初回环夹具曾在 Windows 关闭宿主前清理临时目录，修正关闭次序后源码复验 2/0/0 |
| `npm run eval:v2`、`npm run release:verify` | 场景 24/24，安全 12/12，pass@3 与 pass^3 均为 1，提交前本地制品校验通过 |

## R8 · 批量作业与研发评审

提交 `44b3079970870a15dc23605385b0ae74bd863871` · `feat(r8): run parallel task branches and review immutable workspace changes under approval`。覆盖 D17、D19、D20、E3、E9、E12、E16、E18、E19、E20、E23、E30。[本机授权、评审与回收操作说明](DEVELOPMENT.md)。

- `standaloneDag.ts`、`plugins/batch-inspection` 和 `standalonePlugins.ts` 复用派发器、宿主出站检查、锁定工具、父子任务与不可变回执。批量场景独立读取两组指标，成功分支保留，单支确认失败仅重试一次，冲突待核实。SQLite v17 保留图定义和回执证据，不另建工作流状态机。
- `workspaceReview.ts`、`standaloneDevelopment.ts`、`controlledGit.ts`、`DevelopmentPanel.vue` 实现文件边界、不可变行锚点、评论与主人阻断、版本绑定审批、工作树和三域写锁。评审从当前 Hub 所在执行设备的预配置工作区读取，未开放任意远程设备目录。仅显式双重授权的评论进入指定 Web 会话下一轮，降权或遗忘后失效。原始工作区和 Git 历史不随 Hub 备份。
- 已验证本地仓库与模拟推送，未执行真实推送。Linux 进程表核验需实机复测，Windows 无可靠证据时拒绝删除。单正文 64 KiB，超过阈值和二进制仅元数据。前端聚合差异按共同前后缀划分，间隔改动可能显示中间未改行。首次在新分支发布前须审查登记基准的完整历史。

| 实跑命令 | 结果 |
| --- | --- |
| `node tests/hubConsoleSmoke.mjs` | 真 Hub、生产构建和 Chrome 通过。三个视口、目录、差异转义、行评论与批量本地发布 |
| `npm --prefix packages/console run test -- src/lib/developmentUi.test.ts src/lib/taskCenterUi.test.ts` | 2 文件 7/0/0 |
| `npm run eval:v2`、`npm run release:verify` | 独立复跑通过。场景 24/24、安全 12/12、pass@3 与 pass^3 为 1，提交前验证本地制品 |
| `npm run test:r8` | 8 文件 42/0/1。首轮旧版本恢复缺少 v17 表引入条件，修正后恢复单测 3/0/1、完整专项通过，跳过真实 Redis 校验器 |
| `npm run verify:phase` | 通过。后端类型、边界 6/0/0、协议、迁移和评测通过，test:portable 632 文件 6,123/0/19，另 Chrome 4 文件 63/0/0。合计 6,186/0/19，209 文件受环境限制。控制台构建、检查、测试 43 文件 526/0/0 |

## R9 · 事件接入、独立验收与受限修复

提交 `537d8e4a4d5c1955b090c05bddd6995b55123f23` · `feat(r9): govern automation requests, independent checks and bounded repairs`。覆盖 D4、D17、D18、D20、E2、E3、E6、E9、E12、E13、E14、E16、E18、E20、E21、E22、E23、E28、E29、E30 及 4.4。[配置和复核步骤](AUTOMATION.md)。

1. R9a 在 SQLite v18 接入 `automationCron.ts`、`automationWebhook.ts` 与 `standaloneAutomation.ts`。主人授权后按规则处理带时区的定时任务与原始字节验签的 Webhook。投递去重、拒绝重放、同任务事件归并、限流和代理校验均有回归。外部事件仅申请隔离的 L0 元数据核对，派发时重算权限。
2. R9b 通过 `verificationGate.ts`、`githubChecks.ts`、`standaloneEvaluation.ts` 和 `EvaluationReport.vue` 复核独立的检查结果和评测版本。门禁对当前引用、提交、可信工作流和完整的必需检查做前后复查。离线评测增加三项必过场景，分别核验独立门禁、有界修复和禁止配置执行代码。
3. R9c 的 `standaloneRepair.ts`、`repairPolicy.ts` 和 `controlledGit.ts` 实现一次 L2 限时限额审批、原任务追加执行、日志脱敏外置、指纹熔断与只读对账。仅允许指定普通 TS 或 JS 文件的三种确定性格式修复。Git 复核版本和目标，发布前登记关联。无任意 CLI 写入授权。`cliConfigSync.ts`、`cli_config.rs` 与托盘只接受本机批准的受限数据和服务引用。操作员可以在任务中心核对规则、修复与版本诊断。
4. `standaloneWorkDispatcher.ts`、`workScheduler.ts`、`sqliteUnifiedStorage.ts` 纳入专项 Agent、模型与作业共享五级队列、遗忘事务撤销待批与委派子树、在途无回执冻结。[恢复](RECOVERY.md) 关闭旧授权，清除历史观测和设备报告。MCP 告警回归曾在全量阶段失败，原因是密钥检查枚举了无关的环境变量值。改为先按名称选择 Webhook 变量，并用已启用专项 Agent 的夹具复测。

| 实跑命令 | 结果 |
| --- | --- |
| `node --test` 分段编译测试 | R9a 事件、派发、恢复及回环集成 20/0/1，R9b 验收和报告 29/0/0。数据与最终专项有重叠 |
| `node scripts/backend-test.mjs --file tests/typescript/v2ToolAndTurnAlerting.test.ts --file tests/typescript/r9Scheduling.test.ts` | 11/0/0，验证 MCP 告警、专项 Agent 和并发队列 |
| `npm --prefix clients/desktop-tauri/ui run typecheck`、`test`、`run build` | 类型及生产构建通过，3 文件 24/0/0 |
| `node tests/hubConsoleSmoke.mjs` | 本机真实 Hub 与 Chrome 通过 1300、736、360 三种宽度，含入网、文件、会话、行评审、规则审批、修复诊断和评测报告 |
| `npm run verify:phase` | 通过。类型、边界 6/0/0、协议、控制台构建与检查、迁移报告和离线门禁均通过。test:portable 646 文件 6,203/0/19，另 Chrome 4 文件 63/0/0，后端合计 6,266/0/19。控制台 45 文件 532/0/0。受环境限制另 209 文件未运行 |
| `npm run test:platform-security` | E18–E30 合并专项 39 文件 207/0/1，跳过需要 redis-check-rdb 的真实快照校验 |
| `npm run test:r9` | 16 文件 85/0/1，含真实本地 Git 临时工作区提交和模拟发布、未知冻结、历史授权失效、拒绝脚本与原子遗忘。跳过项同合并专项 |
| `npm run backend:build`、`npm run eval:v2`、`npm run release:verify` | 末尾空行清理后重建 3,405 个输出。独立评测 8 个场景 24/24，7 个必过项 21/21，pass@3 和 pass^3 均为 1，无否决。提交前本地工作树制品校验通过 |

限制与复验范围见 [自动化说明](AUTOMATION.md)。只读 GitHub API、Webhook 和推送适配器用合成数据、本机回环或模拟服务验证。未请求真实 GitHub、推送、部署或登录第三方账户。真实权限范围、检查来源及发布身份需在获准环境复核。设备配置同步仅在 Windows 原生端提供受控落盘，其他平台关闭。缺少 Cargo 和 rustc，未在本机编译或运行 Rust，也没有执行原生签名与安装。设备撤权不能远程抹除离线副本。桌面 UI 依赖与 Chrome 隔离条件同 R5。

## R5-ext · 三层设备接入

承接 v2.2 结账提交 `9070000d4f8c7b43f7984a37f7d11e000c79bb18`。提交 `716e2234cfd76f5ed53a3b0089b3d3fecc2a16c2` · `feat(r5-ext): pin SSH nodes and hand off verified Linux enrollments`。覆盖 D21、E31 及 E3、E4、E7、E16、E18 延伸。

- `protocol/v2` 同步 TS 和 Rust 的设备类型，保留 v1 和 v2 既有帧。控制台 `DeviceNodesPanel` 与 `standaloneDeviceNodes` 提供三组设备、添加节点、审批、只读对账、换绑和紧急撤权。
- `pinnedSsh`、`sshVault`、迁移 v19、宿主遗忘与恢复隔离。审批和未知结果沿用原执行账本，操作期间不向 Agent 暴露登录态。`headlessRelease`、`headless-release.mjs` 与独立 CI 工作流验证签名、来源、版本和 SHA-256，短效邀请绑定既有设备 ID。
- Windows 隔离修复位于 `scripts/lib/backend-test-process.mjs` 和 `backend-test-root.mjs`。每批先创建全部独立目录，子进程按规范文件路径选取专用配置根，整批结束统一回收。保留祖先目录核验和并发门禁。8 个并发子进程使用同一相对配置目录名的专项断言通过。
- [部署条件与复验边界](DEVICE-NODES.md)。Windows 使用可控 SSH 传输、SFTP 帧模拟、合成 Ed25519 签名包及真实回环 HTTP/WS。未登录实际服务器，未执行 Linux 原生安装、真实 CI 签名或 Rust 构建。校验器缺失、Windows 符号链接与 Linux 守护进程测试单列。

| 实跑命令 | 结果 |
| --- | --- |
| `npm run test:r5-ext` | 7 文件，24/0/3 |
| `node tests/hubConsoleSmoke.mjs`、`node tests/consoleFrontendSmoke.mjs` | 实际 Hub 注册与三类节点展示通过。明暗主题三宽度共 317 项通过，无缺失 API、外部请求或浏览器错误 |
| `npm run verify:phase` | 通过。后端类型、边界 6/0/0、协议、控制台构建与检查、迁移和离线评测通过。portable 650 文件 6,217/0/21，另 Chrome 4 文件 63/0/0，控制台 46 文件 537/0/0。209 个环境依赖文件不具备运行条件 |
| `npm run test:platform-security` | `BACKEND_TEST_CONCURRENCY=8`，43 文件 221/0/3。无需串行重跑 |
| `npm run eval:v2`、`npm run release:verify` | 8 场景 24/24、7 项必过集 21/21，pass@3 与 pass^3 均为 1，无否决。提交前工作树制品通过 |

## R7b-ext · 设备直连优先

提交 `3e36523724ef186224353931a2b0e15f0fe8ac6a` · `feat(r7b-ext): authenticate direct device transfers and arbitrate local relay fallback`。覆盖 D22、E32 及 D11、D20、E12、E16、E27、E30 延伸。[操作与复验](TRANSFERS.md)。

- `directSignals.ts` 在 v20 登记同主人设备证书和有期限的候选端点，单次核销探活或文件票据。发布、定向中转与幂等回执受同一事务状态控制。撤权、遗忘和干净恢复会失效旧能力。临时文件不进入核心备份。
- `directTransferEngine.ts` 与 `directTls.ts` 处理分流、缓存、竞速、双向 TLS 1.3、预认证限流、分块校验与独占发布。广播按 UTF-8 计至 256 KiB，直连默认 2 GiB，中转限 50 MiB 和 7 天。`direct*.rs` 与 `DeviceTransfer.vue` 提供设备本地收发、显式定向剪贴板发送、接收目录与独立公网开关。
- 同一回环用例两次传送 52,494,336 字节文件。一次正常完成，一次模拟末尾确认丢失，按已有回执确认，无 Hub 暂存目录。另测过期或伪造票据、错误证书、路由变更、掉线、超限及离线领取。使用真实本机 Hub 和回环 TLS，将候选私网地址映射到本机测试套接字。未实测跨机、公网、DDNS、2 GiB 持续吞吐及 OS 原生底座。Rust 工具链缺失，未运行 cargo test 或 build，桌面 smoke 模拟 IPC。
- 在首轮评测前合入断连修复，构建指纹检查拒绝使用旧输出。执行 `npm run backend:build` 后顺序重跑以下门禁。Windows 环境限制同前，Redis 校验器缺失、文件符号链接权限和 Linux 运行条件分别计入跳过。

| 实跑命令 | 结果 |
| --- | --- |
| `npm run test:r7b-ext` | 8 文件，42/0/1 |
| `npm run verify:phase` | 后端双类型检查、边界 6/0/0、协议、控制台构建与类型检查、迁移与评测通过。portable 652 文件 6,234/0/21，Chrome 4 文件 63/0/0，控制台 46 文件 537/0/0。另 209 个环境依赖文件不可运行 |
| `npm run test:platform-security` | 8 路并发，46 文件 239/0/3。另 `node --test --test-reporter=tap tests/r5ExtIsolation.test.js` 三轮全部通过，每轮 8 个子进程 |
| `npm --prefix clients/desktop-tauri/ui run typecheck`、同目录 `test`、`build` 和 `node clients/desktop-tauri/smoke.mjs` | 类型检查、构建通过，3 文件 26/0/0，360×450、430×620、780×800 交互通过 |
| `node --test tests/r5Desktop.test.js tests/r7bDesktop.test.js` | 9/0/0，含 IPC 权限、传输帧与初始化检查 |
| `npm run eval:v2`、`npm run release:verify` | 8 场景 24/24，7 个必过项 21/21，pass@3 与 pass^3 均为 1，无否决。工作树发布校验通过 |

## v2.4 结账与验收口径

本轮以 v2.2 结账点 `9070000d4f8c7b43f7984a37f7d11e000c79bb18` 为起点，依次提交 R5-ext、R7b-ext 与验收文档。工作分支从 `main` 累计 15 项提交，含 13 个实现阶段与两次文档结账。上表均为对应阶段实跑，专项与全集存在交集，不能相加。两次提交前评测在当时工作树运行，报告中的提交号指向当时的父提交，源码摘要标识实际受测内容。

最终证据随完整 Git Bundle 单独交付，避免在提交内部引用自身哈希。`shiloh-r0-r9-verification.json` 的 `head`、`shiloh-r0-r9-evaluation.json` 的 `provenance.codeCommit`、发布清单的 `commit` 和 Bundle 内演进分支必须一致。[55 条验收索引、实机边界与离线复验](ACCEPTANCE.md)。
