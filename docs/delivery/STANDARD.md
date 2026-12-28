# 无渠道安装与兼容升级

## 首次安装

在可信任的单用户主机上准备 Node 22.15 或更高版本及控制台构建产物。按 [README](../../README.md) 启动，或为下列三个命令传入同一个绝对配置路径。

```sh
node scripts/start-agent.mjs --init-standard --config /path/to/agent-config.sqlite
node scripts/start-agent.mjs --check --config /path/to/agent-config.sqlite
node scripts/start-agent.mjs --config /path/to/agent-config.sqlite
```

初始化操作只允许新路径。默认在 127.0.0.1 的 8787 端口开放首次设置，创建主人账号后不能再次初始化用户。运行中的本机其他用户可能抢先注册，请限制本机访问。模型渠道未配置时，设备和管理服务可用，模型调用在本地停止。可在认证后的模型渠道页指定模型、地址和密钥来源。初始配置的控制台角色为单主人，身份配置项不接受请求正文覆盖。

```json
{
  "version": 1,
  "instance": "shiloh",
  "assembly": "standard",
  "identity": {
    "tenantId": "shiloh",
    "ownerUserId": "owner",
    "agentId": "shiloh",
    "deviceId": "hub",
    "principalId": "owner"
  },
  "console": { "enabled": true, "host": "127.0.0.1", "port": 8787, "allowSetup": true }
}
```

以上为配置包的 host 段。初始绑定目录包含一个中性主管家，连接和会话列表为空。导入或导出仍使用原有配置库命令。没有渠道的配置默认使用 `standard`。显式配置 `personaLiving: true` 可独立启用拟人功能。目标追踪、简报、周期复盘均按各自的设置运行。

## 旧安装升级

停机并按 [恢复说明](RECOVERY.md) 备份。未声明装配且配置了连接的 v1 宿主按 `legacy-compatible` 启动。现有 QQ 和钉钉适配器使用 Redis，不能在该路径删除其服务或清空历史状态。指定了 `identity` 时只采信该对象。没有独立身份的旧配置在升级时按旧版绑定次序兼容解析一次，运行首次取得本机租约时固定到数据库。旧业务中的多个管理员不会因此自动获得管家审批权。建议将升级后的租户、主人和主管家标识明确写回配置包再导入，避免调整旧版绑定顺序时引起冲突。

身份冲突会中止启动。请恢复原身份或为新主人使用独立的数据目录。原数据库内的旧主人记忆保留旧键，受实例身份和原访问策略限制。新数据库的主人范围包含主人标识及实际会话。历史公开记忆保留在来源场景，已清除可携带标志，来源与场景不一致的记录无法召回。删除代次按 Agent 管理，同一 Agent 中其他会话的在途抽取可能一起失效，下次整理时依据当前数据重新生成。

SQLite 主库使用 WAL。实例独占租约每十秒续期一次，未正常退出后最多等四十五秒再启动。恢复流程清除租约并冻结未决动作。升级后如需回退程序及数据，先停机并使用升级前的完整备份，核对升级期间的实际副作用，再恢复服务。

## 平台条件

- POSIX 环境沿用配置文件所有权、权限位及目录检查。SQLite 主机的配置与数据目录须保持私有。
- Windows 使用本地 NTFS 目录和 SQLite 配置。运行账户需可读取祖先目录属性、调用系统 fsutil 查询重解析点，并能管理目标目录中的文件。为服务账号设置私有 ACL，防止不受信任用户读取文件、更换目录或注入链接。Windows 下不启用依赖 POSIX 文件事务的旧 YAML 写入。
- Windows 不支持通过 Node 对目录执行 fsync。发布步骤在文件同步后通过同卷硬链接原子创建目标，拒绝覆盖。断电后的目录项持久性仍取决于本机文件系统。
