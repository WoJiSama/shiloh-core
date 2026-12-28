# 后端测试环境

`environment.json` 使用仓库相对的测试源码路径，统一以 `/` 分隔。JavaScript 项以 `.test.js` 结尾，TypeScript 项使用 `tests/typescript/` 下的 `.test.ts` 源路径。空缺项属于 portable 套件。运行器以测试文件为选择单位，同一文件列出的能力须同时满足。

用 `npm run test:list` 查看测试文件及能力，通过 `npm run backend:test -- --suite portable` 运行可移植套件。通过 `npm run backend:test -- --requires redis` 选择所有 Redis 验收，包括同时需要 POSIX 的文件。按单个源文件可使用 `npm run backend:test -- --file tests/chatTurnDurability.redis.test.js`。默认运行覆盖完整的后端文件清单，报告缺失的能力。显式选择文件或能力时，缺失要求会在执行前报错。

## 能力依据

| 能力 | 测试实际使用的环境 |
| --- | --- |
| `redis` | 真正的 `redis-server` 或连接到该进程的客户端夹具，覆盖 Lua、原子声明、真正的 SCAN 和跨进程持久化。共享的 `tests/helpers/agentRedis.js` 在 Windows 绑定本地 TCP，在 POSIX 使用 Unix socket。内存映射、fake Redis、注入客户端、示例 URL 和导入 Redis 客户端包本身不产生此要求。 |
| `posix` | 测试直接创建 Unix socket，或产品路径验证 Unix UID、真实文件和目录 mode、目录 fsync 等。直接带 `--unixsocket` 的 Redis 启动以及 `agentQzoneRedis.mjs`、`agentGiftSource.mjs`、`agentRedPacketSource.mjs` 需要 `posix` 和 `redis`。配置文件测试实际经过 `src/bootstrap/standaloneAgentConfigSources.ts` 的私有文件检查。媒体资源与 QQ 桥接测试实际经过 `agentMediaArtifactStore.ts` 或 `qqBoundedFileBridge.ts` 对私有目录和只读文件的校验。只构造 POSIX 风格示例路径、验证独立配置结构或向可移植文件写入请求 mode 的测试仍可属于 portable。 |
| `linux`、`linux-root` | Linux 平台专用。Chromium 启动器验收在 Linux 上要求 root 与 Node.js 的 `process.execve`，运行过程中验证真实身份和权限变更。夹具以 Node 子进程充当浏览器。 |
| `linux-systemd` | 真实瞬态单元验收需要系统 systemd、可用的 cgroups v2 memory 控制器，以及启动和停止单元的权限。生产路径使用 `/usr/bin/systemd-run` 和 `/usr/bin/systemctl`。启用变量为 `SHILOH_DICE_LINUX_CONFORMANCE=1`。 |
| `darwin` | macOS 的 `/usr/bin/sandbox-exec` 和 Node.js 权限模式。测试运行真实的 Darwin 诊断子进程。 |
| `browser` | 启动 Chromium、截取生成的图片，或验证浏览器隔离和生命周期。使用 Puppeteer 安装的浏览器，或提供 `PUPPETEER_EXECUTABLE_PATH` 或 `SHILOH_AGENT_TEST_CHROMIUM`。本地 HTTP、DNS 和 UDP 夹具用于隔离浏览器验证。注入浏览器替身的单测本身无需 Chromium。 |
| `release` | `agentPackageConsumer.test.js` 需要 `SHILOH_AGENT_RELEASE_DIR` 指向实际构建的 Agent 发布目录，使用 npm 打包、离线安装和编译外部消费者。消费者会使用真实 Redis 和验证 Unix 文件权限、目录 fsync 的产品接口，因此同时登记 `redis` 和 `posix`。其他可从普通源码构建产物执行的测试可通过同一变量覆盖加载路径。 |
| `symlink` | 属于 platform 套件。用例在临时目录实际创建文件符号链接，并验证读取端拒绝链接或目录逃逸。Windows 需允许当前用户创建文件符号链接。明确使用 Windows junction 的目录用例可在 portable 中运行。 |
| `zip` | 调用 Info-ZIP，使用 `-q -X -0 -MM` 验证真实归档和缺失文件行为。使用内存 ZIP、Node 库或命令替身的测试无需此能力。 |

常规 Node.js 和已安装的包是构建前提。仓库测试使用 Git，设备 OTA 和旧档案迁移有用例调用系统 `tar`。两处使用的标准 tar 参数可由各目标系统的 tar 提供。回环 HTTP、WebSocket、SQLite 内存库和应用内替身按各自文件的实际运行依赖归类。

发布包消费者会列在 `--requires redis` 的清单中，归入 platform 套件。备好 POSIX、Redis 和发布目录后，可以通过 `npm run backend:test -- --requires release` 单独执行发布包验收。

## 已拆出的验收

| 可移植文件 | 移出的验收文件和覆盖 |
| --- | --- |
| `oneBotReverseConnection.test.js` | `oneBotReverseConnection.posix.test.js` 读取具备 Unix 权限保障的宿主配置。`oneBotReverseConnection.redis.test.js` 使用 Redis 验证真实 CLI 预检和私聊持久化。 |
| `chatTurnDurability.test.js` | `chatTurnDurability.redis.test.js` 使用真实 Redis 客户端验证单页返回多个键的 SCAN 恢复。 |
| `dingTalkIntegration.test.js` | `dingTalkIntegration.redis.test.js` 验证 Core 入站实际声明、投递和策略变更。原文件保留 Stream、MCP、候选配置和共享记忆的用例。 |
| `agentFileTextService.test.js` | `agentFileTextWorkspace.posix.test.js` 验证 Unix 所有权、真实进程被杀死后遗留的目录以及定时清理。 |
| `agentDiceScriptProcess.test.js` | `agentDiceScriptProcess.darwin.test.js` 执行真实 Darwin 诊断。原文件验证公开入口、输入限制、JSON 合同和不可用平台。 |
| `agentDiceSystemdRunner.test.js` | `agentDiceSystemdRunner.linux.test.js` 验证真实 Linux 瞬态单元和内核资源限制。 |
| `backendArtifactGuard.test.js`、`consoleFrontendStatic.test.js`、`torrentDownload.test.js` | 对应的 `.symlink.test.js` 验证真实文件链接。路径遍历及普通文件行为在原文件中执行。 |
| `textImageDocument.test.js` | `textImageDocument.browser.test.js` 验证文档卡和知识卡的真实 Chromium 截图，文件结束时关闭本次浏览器。 |
| `qqGroupLogDelivery.test.js`、`qqRequesterArchiveDelivery.test.js` | 对应的 `.posix.test.js` 验证经由私有目录与本地 HTTP 传输的真实大文件。原文件仍验证消息回执、取消和正反向 WebSocket 行为。 |

`agentTaskSchedulingV1.test.js` 的五个用例均使用真实 Redis。`standaloneAgentArchiveMigration.test.js` 继续通过真实 Redis 验证迁移和隐私锁。`standaloneAgentArchiveMigration.symlink.test.js` 验证档案来源的真实文件链接以及失败后的暂存状态，只在隐私锁读取接口注入空快照。

## 仍含多种环境的文件

- 浏览器验收与 DOM 或浏览器替身仍共存于 `agentDouyinRelayProvider.test.js`、`agentMindMapRenderer.test.js`、`agentModrinthCardRenderer.test.js` 和 `agentTextImageRenderer.test.js`。后续可按浏览器启动点拆分。保留使用真实 POSIX 私有文件的抖音 provider 验收。
- `agentYoutubeRelayNetworkNative.test.js` 同时验证目录权限、POSIX shebang 子进程和可移植的 CONNECT/HTTP 规则。`agentTorrentProvider.test.js` 内有一个真实 Info-ZIP 验收，其他用例通过命令替身验证 provider 契约，其中也包含真实文件符号链接。
- `agentDeferredActionMigration.test.js`、`agentDeferredActionRuntime.test.js`、`agentInitialPrompt.test.js`、`agentPersonalWork.test.js`、`agentToolRegistry.test.js` 和 `agentQzone.test.js` 同时含内存场景与真实 Redis 场景。优先按现有 Redis 夹具调用点移动集成用例。
- `agentBinding.test.js`、`agentTextRegistryTools.test.js`、`standaloneAgentConfigDatabase.test.js` 和 `standaloneAgentConsoleAuth.test.js` 的部分用例写入真实的宿主配置、事务或凭据文件。其余纯解析、路由及 SQLite 基础场景可独立执行。
- 部分本地表情、媒体和配置文件测试将真实文件符号链接与其他断言混合。拆分时须保留真实文件链接，目录链接可在支持的平台使用 junction。`agentLocalEmojiMigration.test.js` 和 `agentLocalEmojiRuntime.test.js` 依照已有分支在具备权限时实际创建文件符号链接，Windows 无权限时仍运行硬链接、来源和路径验证。
- `tests/typescript/phase10PcToolsV2.test.ts` 的三项原生设备验收按现有规则在 Windows 和 macOS 执行，其余用例在所有平台执行。原生部分仍适合后续独立拆分。

## Windows 阶段验收

`npm run verify:phase` 在非 CI 的 Windows 主机使用 `--phase`。它按上述预登记的能力清单报告缺失原因和涉及的每个文件，执行全部 portable 和具备所需能力的其他测试。未运行文件的数量和 Node 统计的单项 skip 分开记录。Chromium 可通过 `PUPPETEER_EXECUTABLE_PATH` 指向本地浏览器。该模式不改变显式选项、原有 `npm test`、CI 及 Linux 主机的完整文件选择。发布验收仍须在具备 POSIX、Redis、浏览器和压缩工具的 CI 主机上完成。

在 Windows 嵌套隔离环境中，若已确认 Chrome GPU 子进程因访问被拒而退出，可在仅运行本地合成 HTML 渲染用例时显式设置 `SHILOH_TEST_ISOLATED_WINDOWS=1`。该选项沿用独立控制台冒烟测试的浏览器启动方式，在外层操作系统沙箱内为这些离线夹具禁用 Chromium 自有沙箱并拒绝域名解析。测试先断言产品端未传入禁用沙箱的选项，继续核对 DOM、离线资源、网络请求、取消与关闭。该路径在 CI 和产品中不可用。不得用于真实用户内容或外部页面。
