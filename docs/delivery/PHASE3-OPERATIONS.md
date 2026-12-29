# 三期候选复验手册

本手册针对独立的测试环境。所有占位符都要替换为核验人本机的实际值。真快照隔离环境单独使用[演练入口](../../deploy/rehearsal-phase3/README.zh-CN.md)，不要在迁入后的真实数据上跑合成 CLI 或供应商实验。发布状态见[验收台账](PHASE3-LEDGER.md)。

## 1. 从冻结候选构建

在仓库根目录使用匹配的 Node 24 和已由宿主准备的根目录、控制台依赖。复核候选版本和发布入口。每个环境单独保留输出，记录 Node、浏览器、工具和服务版本。命令均在仓库根目录执行。

```sh
npm run backend:typecheck
npm run backend:build
npm run test:boundaries
npm run protocol:check
npm run standard-runtime-dependency-check
npm run test:phase3
node tests/phase3SqlitePressure.mjs
npm run console:check
npm run console:build
npm run console:test
npm run i18n:check
npm run jargon:check
npm run test:phase3-browser
npm run phase3:evidence
```

完整后端在拥有所需平台能力的 CI 上执行 `npm run verify:phase`，逐项审查条件跳过的测试。真实服务使用 `.github/workflows/verify.yml` 的 `phase3-services` 作业。隔离实机使用 `bash run.sh` 和 `bash run.sh --apply`，逐项签收 R1–R13。不得把任一脚本退出 0 解读为正式上线批准。

运行 `node tests/phase3SqlitePressure.mjs` 会创建独立临时 SQLite 文件，核对 WAL、FULL、250 ms 锁等待上限，并以每批 16 个请求、共 64 批的方式提交 1,024 次读改写。脚本逐笔验证顺序及排他性，记录包含等待时间的端到端分位数和 Node 事件循环直方图。后者的采样间隔为 20 ms，不等于单笔提交耗时。Windows 还会在持有测试文件句柄时核查空闲判定。未能确认空闲时禁止自动清理工作树。

验证发布目录时，在独立测试环境使用 `node scripts/pack-agent.mjs` 的单行输出定位工件，将该目录内容复制到仓库外新建的空目录。按 GitHub Actions 的 Agent 安装步骤执行 `npm ci --prefix "$agent_test_root" --omit=dev --ignore-scripts`。回到源码根目录执行 `SHILOH_AGENT_RELEASE_DIR="$agent_test_root" node tests/phase3AgentPackage.mjs`。该测试核对发布文件摘要、直接生产依赖的真实加载位置、初始化、配置检查与未授权访问响应。单独记录安装结果。若使用离线预装模块复验，需标注依赖来源。

## 2. 纯净宿主与 SQL

测试环境先清除继承的数据库、Redis、代理、渠道、配对、工作流及模型凭据环境变量。选择一个未使用的私有目录，不要指定旧版业务目录。首次启动由主人在回环界面完成设置。

```sh
npm run standard:start -- --init-standard --config <private-root>/config/agent-config.sqlite
npm run standard:start -- --check --config <private-root>/config/agent-config.sqlite
npm run standard:start -- --config <private-root>/config/agent-config.sqlite
```

`--check` 只检查配置，数据库版本、字符集、物理结构和宿主租约在实际启动时验证。未设置主库时使用平台 SQLite。远程模式指定单一 `DATABASE_URL`，兼容 `SQL_DSN`。两个值冲突则阻断。可选独立 `LOG_DATABASE_URL`、`REDIS_URL`。请使用带凭据保护的专用环境。连接池可配置 `SQL_POOL_MAX`、`SQL_POOL_IDLE_MS`、`SQL_POOL_LIFETIME_SECONDS`、`SQL_CONNECT_MS`。MySQL 需使用可信服务证书或固定服务公钥，分别使用 `SQL_MYSQL_CA_FILE` 或 `SQL_MYSQL_PUBLIC_KEY_FILE`。

| 目标 | 命令 | 必要条件 |
| --- | --- | --- |
| SQLite | `npm run phase3:services:sqlite` | 临时文件，自动清理 |
| PostgreSQL 16 | `npm run phase3:services:sql` | 仅回环专用 `shiloh_p3`，PG URL |
| MySQL 8.4 | `npm run phase3:services:sql` | 仅回环专用 `shiloh_p3`，MySQL URL，utf8mb4，独立身份 |
| Redis 7 | `npm run phase3:services:redis` | 仅回环 `REDIS_URL`，同时设置 `SHILOH_CONTRACT_PG_URL` 指向 PG 契约库以验证主库告警和租约 |
| 两种外部 SQL 的合成迁入及整库恢复 | `node scripts/phase3-migration-replay.mjs --service` | 每个引擎单独准备 `shiloh_phase3_contract_import` 与 `shiloh_phase3_contract_restore` 两个空库，`DATABASE_URL` 指向前者，回环 IPv4，禁止连接串附加参数 |

## 3. 宿主机工具准入

分别用真实原生二进制运行。请勿使用 PowerShell、批处理或命令解释器包装路径。记录程序版本、文件摘要、探测退出码。探测成功仅说明帮助文本包含所需能力，仍需逐项验证行为。未安装、仅有包装入口、版本或策略不符合都归为不可用。无需向中台提供原厂账户令牌。

```sh
node scripts/probe-host-cli.mjs codex <absolute-codex-binary>
node scripts/probe-host-cli.mjs agy <absolute-agy-binary>
node scripts/probe-host-cli.mjs dsh <absolute-dsh-binary>
```

将 `SHILOH_HOST_CLI_CONFIG` 指向一个当前用户独占、不可被他人改写的普通 JSON 文件。下例用于获得明确外发许可的合成仓库。所有目录均须为真实绝对路径。工作树根目录必须与仓库目录相互独立。以探测回执替换占位符，先验证只读。

```json
{
  "workspaces": [{
    "workspaceId": "acceptance",
    "root": "<absolute-test-repository>",
    "worktreeDirectory": "<absolute-separate-directory>",
    "taskBookDirectory": "<absolute-private-task-book-directory>",
    "modelEgress": true,
    "profiles": {
      "codex": {
        "executable": "<absolute-codex-binary>",
        "sha256": "<sha256-from-probe>",
        "version": "<version-from-probe>",
        "readOnly": true,
        "controlledWrite": false,
        "allowNativeSubagents": false
      }
    }
  }]
}
```

- 在独立合成仓库中创建一个唯一标记文件，记录初始 HEAD、工作区内容摘要和分支。只读节点完成后对账，检查无法写入、无法派出原厂助手。用同设备、同工具的连续节点验证会话恢复，错误设备或丢失上游引用必须拒绝。
- 在获授权的专用测试机上为 Codex 单独启用 `controlledWrite`。验证分支名 `shiloh/run/<runId>`，确认改前计划必须先通过主人审批，且写入只发生在任务树。再显式启用 `allowNativeSubagents` 与节点开关，核对开关不匹配时拒绝。占用文件句柄或进程身份不明时保留工作树。不要使用自动强删。
- Antigravity 的配置键为 `agy`，在受信只读环境增加 `restrictedMode: "read_only"`，关闭原厂助手。保留另一个原生客户端活跃以验证等待、不抢占和任务书复用。再单独完成需求生成和验收。无法核实活动进程时不可放行。
- DeepSeek 的配置键为 `dsh`。在受信隔离环境选择固定档位，`readOnly` 和 `controlledWrite` 二选一，`restrictedMode` 分别取 `read_only` 和 `controlled_write`。分开验证 `dshProfile` 的 `headless` 和 `acp`。核对 ACP 的多轮、取消、断流、失效租约及禁用未授权工具，写入必须等进程退出。原厂助手的许可须与实际隔离策略和节点开关完全一致。
- 每个工具保留能力结论、退出码和合成文件摘要。验收人在运行中观察脱敏、断连与重新订阅。验收后在主库、日志、Redis、浏览器存储和诊断包查验合成标记是否残留。证据中不放实时输出或登录凭据。

## 4. 设备与任务书

在回环控制台的设备管理页发送邀请。设备生成本机令牌，提交摘要，主人按设备上的六位码确认。邀请只能领取一次，未领取的邀请在进程重启后失效。预授权 Linux 主机仅协商设备状态。普通配对完成后，只有在私有的 `SHILOH_WORKFLOW_DEVICES_CONFIG` 中明确绑定了工作区与工具、端侧已允许相同档案、并在 v2 握手中报告了实际能力，设备才能接收工作流。配置编辑后在独立验证环境重启宿主。

```json
{
  "devices": [{
    "deviceId": "<node-id-from-enrollment>",
    "enrolled": true,
    "workspaces": [{
      "workspaceId": "acceptance",
      "profileId": "review",
      "adapter": "codex",
      "sessionId": "acceptance-review"
    }]
  }]
}
```

已配对设备只使用主库中的令牌摘要，禁止在同一条策略上重复指定 `tokenSha256`。静态登记使用私有文件里的摘要，需从配置中移除并重启来撤权。远程写入档案还须显式限制 `runId` 和 `worktreeId`，不得将只读档案作为任意写入入口。

在测试控制台配置中指定 `console.tokenEnv` 对应的专用凭据环境变量名。将同一受限凭据通过私有环境注入调用端的 `SHILOH_CONSOLE_TOKEN`。调用端的 `SHILOH_CONSOLE_URL` 使用数字回环地址，`SHILOH_APPROVED_WORKSPACE` 使用已许可任务书目录的绝对路径。只允许该目录内的 Markdown 文档，最长 8192 字节。先在画布保存工作流并复制编号。

```sh
node scripts/shiloh-workflow.mjs workflow run <workflow-id> --task-book prd.md --request-id <unique-id>
node scripts/shiloh-workflow.mjs workflow status <run-id>
node scripts/shiloh-workflow.mjs workflow mcp
```

MCP 客户端以最后一条命令启动 stdio 服务。只开放 `trigger_workflow`、`get_workflow_run`。重发同一次请求时沿用相同 requestId。检查主人预授权修改后撤销、达到上限挂起、成功分支不重跑、未知状态待对账、追加轮次单独审批。独立 QQ 联调和引用审批见[演练手册](../../deploy/rehearsal-phase3/README.zh-CN.md)。
