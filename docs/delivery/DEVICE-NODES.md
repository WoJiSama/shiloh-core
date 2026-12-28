# 三种设备接入与换绑

桌面端主动连接 Hub 的 `/ws/devices/v2`，桌面能力取两端协商的交集。Linux 无头端复用同一协议。临时 SSH 节点按需连接，只声明 `exec`、`repo_diff`、`sftp_file_read` 和 `sftp_file_write`。在设备页的三个分组中，同一个设备 ID 只显示一次。

## SSH 前提

1. 在 Linux Hub 使用独立服务账号、系统 OpenSSH 客户端 `/usr/bin/ssh` 和 root 管理的粘滞位 tmpfs `/dev/shm`。用受保护的服务环境变量 `SHILOH_SSH_VAULT_KEY_FILE` 指定数据目录外的绝对规范路径。该文件必须由服务账号持有，仅本人可读写，内容为 32 个随机字节。请将其与数据库分开保管。未配置时 SSH 注册、执行和升级关闭。
2. 为目标机准备独立的非 root 受限 Linux 账号。通过可信的带外渠道核对目标的 `ssh-ed25519` 主机公钥和无填充的 `SHA256:` 指纹。跳板可选，须独立固定公钥和指纹，使用同一登录密钥。控制台只允许在安全上下文中提交私钥文件。服务端禁止密码、自动接受主机、环境中的 Agent、隐式配置和默认身份。
3. 在设备页添加 SSH 节点，勾选指纹核对确认，选择未加口令的专用 OpenSSH Ed25519 文件（最多 32 KiB）。控制台不提供读回或导出。指纹变化时停止连接，重新带外核实后撤销旧登记再注册。每次操作使用独立临时文件与固定的 known_hosts。工作区为 `~/shiloh-workspace`，由该账号独占并限制其他写入者。SFTP v3 无法通用地证明远端硬链计数或阻止同账号并发替换，须由受管主机隔离工作区，禁止越界硬链和竞争写入。
4. 状态检查仅运行 uptime。固定诊断读取内核版本和运行时长。仓库差异只返回已暂存文件统计。文本限 UTF-8、8 KiB，逐级检查路径，只允许独占新建文件。四项操作和升级均需主人单次 L2 确认，绑定设备、目标、参数摘要、任务和五分钟时限。没有任意 shell 参数、断网保活或自动重试。
5. 结果不明时任务冻结。对账仅承认目标文件内容摘要匹配或升级邀请对应的 v2 节点已通过协商。其他情况保留 `unknown`。紧急撤权会同时撤销待完成的升级和关联身份，清除 SSH 密钥，旧任务仍待核实。

## 升级与收权

签名流水线为 `.github/workflows/headless-release.yml`。受保护的主分支及 headless-release 环境单独保存签名私钥。Hub 只需要下列部署参数。

| 环境变量 | 值 |
| --- | --- |
| SHILOH_PUBLIC_ORIGIN | 目标可访问且证书有效的 HTTPS Hub。也可使用已配置的可信反代入口 |
| SHILOH_HEADLESS_RELEASE_DIR | 只读、不可变、本地真实目录，包含 headless.mjs、manifest.json、manifest.sig |
| SHILOH_HEADLESS_RELEASE_SOURCE | 允许的发布仓库 owner/repository |
| SHILOH_HEADLESS_RELEASE_COMMIT | 完整 40 位小写 Git 提交号 |
| SHILOH_HEADLESS_RELEASE_VERSION | 数字三段版本 |
| SHILOH_HEADLESS_RELEASE_PUBLIC_KEY | 独立核准的 Ed25519 原始 32 字节公钥，标准 Base64 |

在 SSH 卡片选择升级并核对制品摘要。Hub 在申请和审批时校验同一份签名清单、来源、版本、提交、长度和 SHA-256。目标需有 `/usr/bin/python3`、`/usr/bin/node`（22.15+）、可用的用户级 systemd 管理器，且已按本机策略允许服务在断开登录后运行。安装器再次检查摘要，仅新建专用目录和用户服务。短效邀请经加密连接的标准输入传给单次注册进程。用户服务 `shiloh-headless.service` 从本机专用状态目录读取设备身份，主动连接 Hub。残留安装或同名单元会阻止自动覆盖，失败时由主机管理员核实。

待相同设备 ID 的已审批身份上线，确认只协商了 `device.status` 与 `task.receipt`。若显示待核实，先点只读对账。选择切换并确认安全擦除 SSH 私钥。Hub 记录审计，覆盖、同步、删除该节点密文文件，恢复时也不会从核心备份取回密钥。请另行在远端移除不再需要的登录公钥。Hub 的删除范围仅含其管理的凭据，无法保证物理介质、系统快照、交换区或 JavaScript 引擎历史内存副本的法证擦除。

## 复验范围

`npm run test:r5-ext` 覆盖本机回环 HTTP 和 WS v2、合法及篡改的签名包、模拟传输、SFTP 帧、主机固定和隔离恢复。Linux CI 还会执行独立制品的注册和重连用例。真实 OpenSSH、跳板、服务管理器、CI 签名环境和多平台系统权限须在获准测试机复核。
