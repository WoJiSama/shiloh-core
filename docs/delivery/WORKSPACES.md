# 工作区、评测和离线验证

在仓库根目录执行 npm 脚本。要求 Node 22.15 或更高，TypeScript 5.9.3。根锁文件登记 npm workspaces，控制台另保留其独立锁文件。内网镜像或离线缓存须包含依赖包。旧版安装路径和新源码目录对应关系如下。

| 目录 | 职责 | 允许引用的内部层 |
| --- | --- | --- |
| `packages/plugin-sdk` | 插件协议、共享消息类型、纯策略与校验 | 自身 |
| `packages/core/contracts` | 核心领域类型、协议和共用配置声明 | SDK |
| `packages/core/kernel` | Turn、流式提供方、审批和模型上下文 | contracts、SDK |
| `packages/core/control-plane` | 设备、事件、插件宿主与场景执行 | kernel、contracts、SDK |
| `packages/core/butler` | 目标、简报、整理和复盘 | kernel、contracts、SDK |
| `packages/core/storage-sqlite` | 同库迁移、执行与记忆持久化 | contracts、SDK |
| `packages/console` | Vue 控制台 | contracts、SDK |
| `plugins/*` | 官方扩展及渠道实现 | SDK |
| `apps/server` | 运行时装配、旧功能兼容、离线评测 | 五个核心内部层、SDK 和官方插件 |
| `clients/windows-companion` | 现有 C# 伴侣 | 独立构建 |

从 `apps/server/bootstrap` 查找启动模块。旧 `dist/backend` 路径由 `scripts/lib/workspace-layout.mjs` 映射，避免破坏 JS 宿主、旧设备打包和恢复脚本。新增后端模块时保证运行时路径唯一。构建门禁检查源码和输出的完整列表。控制台构建完成后原子发布到 `console/frontend/dist`。

## 本地复验

```sh
npm run test:r4
npm run test:portable
npm run verify:phase
npm run eval:v2 -- --k 3 --output .build-eval-report.json
npm run release:verify
```

离线评测给每轮独立数据库和临时目录。`pass@k` 统计至少一次通过的场景占比，`pass^k` 统计连续 k 次全通过的场景占比。必过项单列，一次失败即可否决。离线结果绑定 HEAD 和实际源码摘要。提交前以摘要区分同一 HEAD 的不同工作树。若要核对正式制品，使用干净分支重建并按 SHA 核对。控制台浏览器验收用 `npm run console:smoke`，可用 `CHROME_PATH` 指定本地 Chrome。

`npm run release:verify` 在未提交工作区仅校验临时副本，要求先按当前源码构建。干净工作区会验证 `.release/<HEAD>`，首次运行时自动打包。安全的本机安装回滚演练见 `tests/r4Release.test.js`。发布包只带运行必需资源、工作区清单、锁文件与构建输出。独立 Agent 的编程材料通过单独的源码归档提供。
