# 后端测试

从仓库根目录安装依赖，建议使用 Node.js 24。使用 Node.js 22 时请选 22.15 或更高的小版本，部分测试夹具依赖 `node:module` 的 `registerHooks`。日常开发可用 `npm run test:portable`。`npm test` 和 `npm run test:all` 执行完整后端套件，`npm run verify:phase` 继续执行完整后端和前端门禁。Linux CI 还会安装独立 Agent 发布包并运行消费端测试。

| 命令 | 测试范围 |
| --- | --- |
| `npm run test:portable` | 无额外环境要求的 JS 和 TypeScript 测试 |
| `npm run test:integration` | 需要 Redis、Chromium 或 ZIP 等外部能力的测试 |
| `npm run test:platform` | 需要 Linux、macOS、其他 POSIX 能力或文件符号链接权限的测试 |
| `npm run test:redis` | 所有使用真实 Redis 的测试，包含同时需要平台能力的文件 |
| `npm run test:redis -- --suite integration` | 只运行无需额外平台能力的 Redis 文件 |
| `npm run test:list -- --suite platform` | 列出平台测试的源路径和能力标签 |
| `npm run test:list -- --requires redis` | 列出使用真实 Redis 的文件，以及各文件的其他要求 |
| `npm run backend:test -- --requires release` | 验证已安装的独立 Agent 发布包及外部消费者 |
| `npm run test:file -- tests/backendTestSuites.test.js` | 按源路径执行单个测试文件 |
| `npm run test:file -- tests/backendTestSuites.test.js --file tests/typescript/foundation.test.ts` | 在一次测试运行中混合选择 JS 和 TypeScript 文件 |

无参数的 `npm run test:list` 会列出完整清单。选文件时可直接复制清单里的仓库相对路径。清单命令只扫描源文件和环境配置。测试命令会构建后端，选中 TypeScript 测试时还会重新编译测试工程。`BACKEND_TEST_CONCURRENCY` 默认是 `4`，可设为 `1` 到 `32`。`BACKEND_TEST_TIMEOUT_MS` 默认是 `600000`，可设为 `1` 到 `2147483647`，它直接使用 Node.js `node:test` 的测试超时语义。每个测试文件保留独立的 Node.js 进程。

## 环境要求

- `redis` 需要 `redis-server --version` 在 PATH 上可用。相关夹具启动自己的临时 Redis 实例。
- `browser` 可通过 `npx puppeteer browsers install chrome` 安装 Chrome。也可用 `PUPPETEER_EXECUTABLE_PATH` 或 `SHILOH_AGENT_TEST_CHROMIUM` 指向本机的可执行 Chromium。用 `npm run test:file -- tests/textImageDocument.browser.test.js` 单独执行文档卡和知识卡截图验收，HTML 与模板规则可在 portable 套件执行。
- `zip` 需要 `zip -v` 可用的 Info-ZIP。`symlink` 需要能在系统临时目录创建文件符号链接。
- `posix` 需要 Unix 用户和组接口。`linux` 需要 Linux。
- `darwin` 需要带 `/usr/bin/sandbox-exec` 的 macOS。`linux-root` 需要支持 `process.execve` 的 Node.js 和 Linux root 身份。`linux-systemd` 需要支持 cgroups v2 的 Linux systemd 环境，并设置 `SHILOH_DICE_LINUX_CONFORMANCE=1`。
- `release` 需要将 `SHILOH_AGENT_RELEASE_DIR` 指向已安装的独立 Agent 发布目录，并为离线安装准备 npm 缓存。外部消费者会连接真实 Redis，验证 Unix 文件权限与目录同步，因此该测试属于 platform 套件，也会出现在 `--requires redis` 的完整选择中。Linux CI 提供这三个运行条件。[独立发布包验证](../.github/workflows/verify.yml)

完整运行会在开始时列出缺少的能力并继续执行完整文件集合，由各测试处理自身运行条件。按套件或 `--requires` 筛选时，缺少任何所选文件的常规依赖都会报错。Windows 上即使安装了 Redis，`npm run test:redis` 也会检查 Redis 用例的 POSIX 要求。可用 `npm run test:redis -- --suite integration` 运行无需额外平台能力的 Redis 文件。macOS 沙箱、Linux root、Linux systemd 和已安装发布包属于有独立运行条件的验收，点名文件或其条件标签时会检查所需环境。其余运行会报告缺少的条件，并由测试内的守卫处理。

新增环境依赖时，以源文件的仓库相对路径更新清单。未登记的 `.test.js` 和 `tests/typescript/` 下的 `.test.ts` 进入便携套件。运行时 TypeScript 测试统一放在 `tests/typescript/`，`tests/types/` 保留给编译期类型契约。需要文件符号链接权限的测试归入平台套件，Redis 等外部依赖可同时登记，`--requires` 可以跨套件选择这些文件。[环境清单](../tests/suites/environment.json)
