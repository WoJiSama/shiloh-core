# Phase 3 隔离演练

本演练由独立复核人从冻结候选版本执行。根目录固定为 `/opt/shiloh-phase3-rehearsal/`。入口仅启动或停止演练容器、运行契约检查、读取离线快照并迁入私有目标。生产切换需主人另行批准。

## 主机和工件

- 目标 Debian 13、Node 24、Docker Engine 26.1.5、Compose v2（支持 up --wait）、本机 default context。建议专用 Linux 账号。确认目录归当前账号所有且权限 0700。拷入本目录的全部文件，脚本采用 LF 换行。将冻结代码、锁定依赖和对应的 Linux 构建放在 source/。在该目录核对摘要并运行 npm run backend:build 和 npm run console:build。预置 postgres:16、mysql:8.4、redis:7 镜像，记录其摘要，脚本使用 --pull never。
- 演练网络仅限同名 Compose 项目。数据库分时启动，PostgreSQL 35432、MySQL 33306、Redis 36379、演练控制台 38787、测试网关 38711 均绑定回环。Docker 26 需在主机防火墙确认局域网不能访问所列端口。勿操作其他项目容器或全局 Docker 配置。
- 按可用 4.5 GiB 和磁盘 19 GiB 控制资源。启动检查当前引擎与 Redis 上限另加 768 MiB，迁移预留 1 GiB 内存和 2 GiB 可用磁盘。磁盘检查只统计该目录，另核对不可读容器目录、镜像和日志占用。容器服务密钥由入口复制至容器临时内存文件系统再降权读取，勿打开命令回显。
- offline-snapshot/ 仅可放授权导出的、已完成 checkpoint 的离线副本，支持只读绑定挂载或文件与目录都无写权限的副本。不得直接挂载旧服务目录，不允许嵌套挂载、符号链接、硬链接、WAL 或 journal。核对 config/agent-config.sqlite、data/production/jarvis-unified.sqlite 和 data/production/.shiloh-model-key 原始摘要，主密钥应为当前用户所有、32 字节、0400。记录迁移后相同的源摘要。
- 从隔离副本的移交流程使用受信私有终端。证据签收只包含汇总计数、状态、摘要和错误分类。保留权限为 `0600`，日志不记录实例私有路径、账号凭据、原始消息、任务书正文、个人可识别数据或观战内容。

## 一键检查与分步复验

在演练账号的私有环境设置 REHEARSAL_OWNER_USER_ID，值取自获授权的主人身份。运行 bash run.sh 执行分时服务契约和快照预检。核对通过后，bash run.sh --apply 将再次实测契约、执行 dry-run、apply、两次 verify 和宿主配置校验，结果保存在 results/replay.*/ 下，退出时停止本演练容器。已存在目标时请使用分步 verify。运行时勿同时执行其他演练操作。

```bash
cd /opt/shiloh-phase3-rehearsal
bash run.sh
# 复核首次输出中的快照身份、核对数量、零未决项以及私有目标后再执行。
bash run.sh --apply
```

R11 和 R12 的真实设备与测试网关应由独立复核人在受控环境分别见证。一键脚本的宿主校验仅解析配置。启动阶段清除继承的模型、GitHub、设备和宿主 CLI 配置，防止误触原有服务。设备、工具和工作流的联调使用独立合成数据及重新登记的测试端，参见[三期验收台账](../../docs/delivery/PHASE3-LEDGER.md)。

在演练根目录运行以下命令。初始化创建专用演练密码与 Redis ACL，重复调用保留已有密码。

```bash
bash rehearsal.sh prepare
bash rehearsal.sh start pg
bash rehearsal.sh status
bash rehearsal.sh contract pg
bash rehearsal.sh contract redis
bash rehearsal.sh stop

bash rehearsal.sh start mysql
bash rehearsal.sh contract mysql
bash rehearsal.sh contract redis
bash rehearsal.sh stop
```

验收过程中定时查看 `bash rehearsal.sh status` 和仅本项目的容器指标。记录容器启动、内存峰值、磁盘占用、事务返回、依赖连接状态和降级/恢复时刻。依据 4.5 GiB 和 19 GiB 边界控制并发。Redis 故障由测试进程的独立回环代理制造，覆盖冷启动拒连、已连接后不响应和主动断开，不停止现有服务。PostgreSQL 运行期间，契约脚本将告警、独占租约及拒绝重复领取的检查写入专用 `shiloh_p3` 契约库，核对 `redis_failure_keeps_postgres_host_exclusive`。在只运行 MySQL 时单独验证 Redis 会使用临时 SQLite。重连后核对半开恢复条件和告警幂等。不得用本机 RESP 测试桩签收 R4 或 R5。

GitHub Actions 的 `phase3-services` 作业还为两种外部 SQL 服务分别创建合成导入和恢复空库。独立执行这部分时按 `.github/workflows/verify.yml` 为该引擎单独准备 `shiloh_phase3_contract_import` 和 `shiloh_phase3_contract_restore`，使用同一回环端点和仅对这两库有权限的账号，将 `DATABASE_URL` 指向前者。使用 MySQL 时提供 `SQL_MYSQL_PUBLIC_KEY_FILE`。运行 `node scripts/phase3-migration-replay.mjs --service`。这两个一次性空库与真快照演练库分开，复跑使用全新容器。

离线迁移的 `target-instance` 固定为 `shiloh-production` 以匹配预期逻辑标识，目标物理目录固定为 `private-target/`。在终端设置经授权的 `REHEARSAL_OWNER_USER_ID`。先检查 `dry-run` 输出。零未决项且比对项已审阅后，依次执行 `apply` 和 `verify`。

```bash
bash rehearsal.sh start pg
bash rehearsal.sh migrate-pg dry-run
bash rehearsal.sh migrate-pg apply
bash rehearsal.sh migrate-pg verify
bash rehearsal.sh migrate-pg verify
```

迁移使用独立的 PostgreSQL 数据库，由脚本传入 `--offline --rehearsal --re-seal`，写入独立回环端口并取消原控制台账户引用。再次执行 `apply` 应因目标已存在而拒绝。重复执行 `verify`，核对源指纹后再启动标准宿主。

```bash
bash rehearsal.sh host-check pg
REHEARSAL_APPROVED_HOST_CONFIG=local-only bash rehearsal.sh host-run pg
bash rehearsal.sh stop
```

`host-check` 以迁入配置运行 `npm run standard:start -- --config <目标配置> --check`。`host-run` 在启动 `scripts/start-standard.mjs` 前预加载 HTTP 限制模块。运行前逐项核对外部目标，只启用获授权的演练端点。先在宿主终端按 Ctrl+C，再停止服务。MySQL 保持原厂认证，脚本从专用容器复制公钥到私有临时目录，再让契约客户端固定使用该公钥。


## QQ 隔离联调

演练宿主清除继承的渠道、设备和凭据池配置，预加载 loopback-only.mjs 限制模型 HTTP 外发。该限制覆盖宿主 fetch，仍须由主机防火墙阻断外部访问。在两个独立终端中注入专用测试变量。宿主终端设置 REHEARSAL_QQ_ACCOUNT_ID、REHEARSAL_QQ_OWNER_ID 和 REHEARSAL_QQ_SIGNING_KEY（32 字节随机值的无填充 base64url），再运行上面的 host-run。网关终端设置 ONEBOT_ACCOUNT_ID、ONEBOT_OWNER_ID、SHILOH_CHANNEL_SIGNING_KEY 为对应的测试值，另设置 ONEBOT_EVENT_SECRET、ONEBOT_ACCESS_TOKEN、ONEBOT_SEND_PRIVATE_URL。只向专用 OneBot 回环实例开放，配置回调路径 http://127.0.0.1:38711/onebot。

    cd /opt/shiloh-phase3-rehearsal/source
    QQ_GATEWAY_HOST=127.0.0.1 QQ_GATEWAY_PORT=38711 SHILOH_CHANNEL_NODE_ID=qq-rehearsal SHILOH_CHANNEL_CALLBACK_URL=http://127.0.0.1:38787/channel/v1/qq-rehearsal/inbound node scripts/qq-gateway.mjs

使用独立测试 Gateway、机器人账号和明确允许的测试私聊。网关配置与演练 Hub 放在专用路径，目标指向单独启动的演练 Hub 回环端口，原有 Gateway 和 QQ 群保持原状。使用合成命令测试绑定、文本和引用审批。凭据只在核验人自己的环境中注入，日志记录消息和审批的验收状态便于复核。依序核对测试账号私聊可执行、错误标识拒绝、过期和重放拒绝、显式批准仅消费一次、只读操作权限、网关断开对 Hub 主路径的影响。在本机另观察一轮工作流审批、重试、取消和纯内存观战。

## R1–R13 验收映射

下表将 PRD 的 P3-E32 和实库、迁移、独立接入要求展开为演练检查项。默认状态为待独立复核。逐项记录冻结版本、日期、执行人、退出码、脱敏摘要和结果。

| 编号 | 验收项 | 成功证据 |
| --- | --- | --- |
| **R1** | 冻结版本、工件摘要、独立目录、回环服务和资源边界 | 待执行 |
| **R2** | PG 16 的启动、迁移、身份隔离与事务回滚 | 待执行 |
| **R3** | MySQL 8.4 分时实测，Unicode、DDL 重入及事务一致性 | 待执行 |
| **R4** | Redis 7 专用身份、读写、过期及缓存基线 | 待执行 |
| **R5** | Redis 中断降级、主库可用、持久告警和自动恢复 | 待执行 |
| **R6** | 实际旧快照授权、版本和源指纹的离线完整性 | 待执行 |
| **R7** | `--dry-run` 脱敏库存及 `unresolvedCount = 0` | 待执行 |
| **R8** | 隔离主库真实导入、目标实例重封装及导入对账 | 待执行 |
| **R9** | `--verify` 逐表、主体、索引、关联和权限抽查 | 待执行 |
| **R10** | 重跑幂等，目标冲突拒绝，失败可复验及源指纹保持 | 待执行 |
| **R11** | 设备和工作流真实调度、审批、局部保留、未知冻结和内存观战 | 待执行 |
| **R12** | 外置 QQ 真渠道、主人引用审批、拒绝重放及网关断开边界 | 待执行 |
| **R13** | 冻结候选、执行人、日期、证据、缺陷修订和复验独立签收 | 待独立签收 |

本包在开发工作区做 Shell 语法和 Compose YAML 结构检查。真实服务、离线快照及 QQ 验收由独立复核人在隔离主机运行。
