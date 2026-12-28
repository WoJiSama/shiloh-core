# Core 离线备份和恢复

使用 Node.js 22.15 或以上版本。命令适用于 SQLite 格式的独立 Core 配置。使用旧版 YAML 的部署先按原流程导入配置库。备份和恢复目标的父目录须预先创建并限制写权限。目标路径必须尚未存在。

## 备份

1. 停止源 Core、计划任务、设备入口及其他写入进程，等待关闭完成。相关写入须在整个备份期间保持停机。
2. 无渠道的标准安装使用 `--redis absent`。使用 Redis 的环境中，Redis 管理员在应用写入停止后生成 RDB，例如使用 Redis 的 `SAVE`，等待保存完成，再将单一 RDB 文件放到管理员私有目录。使用兼容版本的 `redis-check-rdb`。即使启用 AOF，也须生成完整的 RDB。
3. 核对本地数据与 RDB 来自同一停机窗口，再执行以下命令。

```sh
node scripts/core-recovery.mjs backup --offline --config /srv/core/config/agent-config.sqlite --snapshot /srv/backup/core-001 --redis included --redis-rdb /srv/private/dump.rdb --redis-check-rdb /usr/bin/redis-check-rdb
node scripts/core-recovery.mjs verify --snapshot /srv/backup/core-001 --redis-check-rdb /usr/bin/redis-check-rdb
```

`--offline` 表示操作方已确认停机。工具拒绝任何 SQLite WAL、SHM 和 rollback journal，即便文件为空。若发现遗留文件，先让原库完成正常恢复和关闭，再重试。切勿手动删除 sidecar。备份发布前会重新核对输入摘要。

确实没有 Redis 状态时指定 `--redis absent`。使用 Redis 但未取得 RDB 时指定 `--redis external`，成功退出仅表示本地文件完成校验。后两种模式省略 RDB 和校验程序两个参数。Redis 声明来自操作方，当前独立 Core 正式启动仍需要 Redis。

## 内容及保护

| 类别 | 包含内容 |
| --- | --- |
| 核心配置 | `config/agent-config.sqlite` 中的宿主、人设、绑定及配置版本 |
| 恢复材料 | `data/.shiloh-model-key`。使用封装模型密钥的配置必须备份此文件 |
| 核心持久数据 | `jarvis-unified.sqlite` 中的记忆、回执、承诺及设备；设置、目标、自省、简报、回合诊断；受管理的游戏、表情包、账号、控制台用户、操作日志、用量和持久媒体授权数据 |
| 外部持久状态 | 显式提供的 Redis RDB。环境变量、系统服务、自定义外部文件和设备侧状态由原管理方单独保全 |
| 排除内容 | 媒体、磁链、群录、文本传输和存储中转目录，以及临时文件、锁和 SQLite sidecar |

清单记录相对路径、类别、大小和 SHA-256 摘要。校验拒绝路径穿越、所选目录和文件的符号链接、文件硬链接、额外文件及摘要不匹配。SQLite 执行完整性和外键检查，Redis RDB 须有原生校验和，并通过指定的可信本地校验程序。按凭据级别保护快照，建议把清单摘要登记到独立可信位置。核对源配置中的外部路径及环境密钥，避免干净环境意外访问生产资源。

## 恢复演练及切换

```sh
node scripts/core-recovery.mjs restore --snapshot /srv/backup/core-001 --root /srv/recovery/core-001 --redis-check-rdb /usr/bin/redis-check-rdb
```

快照声明 `absent` 或 `external` 时省略校验程序参数。恢复工具重写配置的 `dataDir` 为恢复根下的 `data`，并生成 `recovery-report.json` 供核对冻结数量。配置入口使用恢复后的 `config/agent-config.sqlite`。以与快照匹配的版本在隔离环境部署。验证配置、记忆、回执、设备授权和任务状态。测试启动须使用测试身份和全新隔离 Redis，生产设备、平台和旧 Redis 应保持断开。

恢复撤销旧设备注册凭据和任务租约，清除设备环境快照。承诺、跨设备任务、OTA、QQ 处理记录和主人回合中缺少可靠回执的在途记录置 `unknown`。较旧快照中的待执行计划及可重试主人请求也冻结，防止快照之后已执行的旧任务重放。保留已保存的终态和原有 `unknown`。查核外部回执后再做人工决策，任何新执行都须经正常入口并使用新标识。

SQLite v10 恢复时清除 `platform_host` 的运行租约，保留原身份绑定、记忆分区和删除代次。

游戏的原定时授权记录保留在 `game-quarantine/`，避免恢复环境启动后对原会话发送超时消息。其余持久游戏数据随备份恢复。

Redis RDB 恢复到 `redis-quarantine/dump.rdb` 后可用同一校验程序重验。需要读取持久数据时，复制到与 Core Redis 完全隔离、匹配版本的维护用 Redis，以受限 Unix socket 启动并关闭 TCP。不要把 Core 接入维护实例。旧 RDB 可能包含未执行队列、旧审批、租约和幂等状态。只按业务审查结果手动迁入已确认安全的非执行数据，逐项核对回执。将完整旧 RDB 导入运行实例会绕过上述防重放边界。

离线恢复只知道快照中已有的标识。对于快照之后新增且缺少可用回执的请求，切换时须清理或隔离上游积压及设备端遗留请求，再重新注册设备并恢复流量。

本地演练执行 `node --test tests/r0Recovery.test.js`。要同时运行 Redis RDB 校验演练，设置环境变量 `SHILOH_RECOVERY_TEST_REDIS_CHECK_RDB` 为可信的校验程序路径。

## v11 至 v18 的执行授权

恢复前停止所有写入，包括订阅作业、设备、事件接入与 Git 工作区操作。暂停上游投递，核对快照之后已发生的变更。还原脚本根据实际迁移版本处理以下状态。

- v11 至 v13 撤销执行租约、待批申请、设备邀请和设备注册。排队中与已运行的执行、未完成的事件转为 `unknown`。证据只保留有效且明确列入备份的记录。
- v14 至 v16 取消会话正文和模型授权，清除同步窗口的正文，将在途 CLI 作业和预留额度冻结。清除档案报告和能力探测结果。临时文件与剪贴板不在核心快照内。不要把旧互传目录挂回新实例。
- v17 提升评审授权代次。工作区和 Git 历史不在快照内，须另行核验其实际版本、本地变更、受控分支和上游回执。
- v18 关闭未结束的修复授权，清除自动化规则授权、历史门禁观测和设备同步状态报告。先只读核对现有任务与设备快照，再重新批准规则和配置。恢复不会自动启动修复、重放推送或撤销设备已经写入的本地数据。
