# 开发与贡献

[English](CONTRIBUTING.en.md) · [项目首页](README.md)

使用 Node.js 24 或更新版本运行安装器和直接加载源文件的离线回归。项目包声明运行时所支持的最低 Node 版本。在根工程和 Console 工作区安装锁定依赖。

```sh
npm ci
npm ci --prefix packages/console --workspaces=false
npm run backend:typecheck
npm run backend:build
npm run console:build
```

Windows 上在桌面 UI 目录安装依赖前先核对其依赖目录。如果 `node_modules` 是共享联接点，保留联接及目标。开发 Web Hub 使用上面的根工程和 Console 安装即可。

## 在正式入口开发

- 宿主装配和服务操作位于 `apps/server/bootstrap`，核心权威与存储位于 `packages/core`，Web 前端位于 `packages/console`。`packages/console/src/shared-ui` 保持独立于 Node、HTTP 和 Tauri。
- 经 `packages/plugin-sdk` 与插件工作区接入新渠道。由 Hub 管理权限、审批票据和执行记录。[渠道开发指南](docs/channels/README.md)
- 新增控制台文案和公共消息码时同时维护 `zh-CN` 与 `en-US`。设备消息使用生成的 TypeScript 与 Rust 协议类型。
- 保留旧记录和两种宿主装配方式的兼容性。SQLite 迁移需同步更新离线恢复，并验证在干净环境中恢复。[架构与接口](docs/architecture/phase2.md) · [安全基线](docs/SECURITY_BASELINE.md)

## 验证改动

```sh
npm run test:boundaries
npm run i18n:check
npm run jargon:check
npm run backend:typecheck
npm run test:portable
node --test tests/phase2Domain.test.js tests/phase2Install.test.js
```

修改设备协议后执行 `npm run protocol:generate`，并用 `npm run protocol:check` 校验生成文件。可通过 `node scripts/backend-test.mjs --list` 查看用例列表，使用 `--file` 执行指定的编译后端回归。Windows 安装器覆盖需要 Git Bash 和 Windows PowerShell。[后端测试说明](docs/testing.md)

## 外部环境验证

离线测试覆盖源码契约、本地夹具和签名安装行为。原生 Tauri 构建需要 Rust、目标系统构建工具与生成的依赖锁文件。在 Windows、macOS 和 Linux 上运行桌面发布流程，并实测注册、直播、停止执行与本机确认。在具备 Docker 的宿主机验证构建和 Compose 启动。使用获准的原厂账号和物理设备校验真实 CLI 与直连行为。为每项外部检查保留平台、命令和观测结果。[Docker 部署](docs/deployment/container.md)
