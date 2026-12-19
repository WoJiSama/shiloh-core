# Web 和设备请求重放审计

2026-12-19 在 `b6ef1e5` 的本地工作区复现。同一条消息成功后重发，Web 与配对设备都执行了两次模型回合，并分别创建了两条相同提醒。设备只去重了用户消息，历史中仍有两条助手回复。

## 验收结果

使用合成模型、模拟设备、内置提醒工具以及隔离的 SQLite 数据库，未向真实用户发送通知。

| 入口 | 重复提交条件 | 修复前新增提醒 | 修复后新增提醒 | 修复后会话 |
| --- | --- | ---: | ---: | --- |
| Web | 同一会话、同一发送者、同一 `clientTurnId` | 2 | 1 | 一条用户消息和一条助手回复 |
| 配对设备的 Web 会话 | 同一会话、同一设备、同一 `requestId` | 2 | 1 | 一条用户消息和一条助手回复 |

在已安装依赖的仓库根目录运行 `npm run test:file -- tests/typescript/agentReminderReplay.test.ts --file tests/typescript/deviceOtaAndCrossTask.test.ts`。[请求回归](../../tests/typescript/agentReminderReplay.test.ts) 覆盖并发、重启、请求冲突、权限、历史删除、审批以及重试。另有[跨设备任务测试](../../tests/typescript/deviceOtaAndCrossTask.test.ts)。

## 请求处理

- [主人会话入口](../../src/modules/kernel/infrastructure/ownerTurnRequests.ts) 用平台、当前 Agent 和会话、发送者及请求标识确定一次请求。Web 使用 `clientTurnId`，配对设备使用平台消息标识，设备 ID 包含在平台消息标识或会话范围中。同一编号对应不同正文或模型可见附件时，拒绝重复执行。
- [SQLite 账本](../../src/modules/storage/infrastructure/sqliteOwnerTurnRequestStore.ts) 在调用模型前登记请求。同一内核中并发提交相同内容时等待首次结果。其他进程看到处理中记录时不会接管。完成后重发只读取仍可见的原消息和仍待批准的操作，按当前出站规则重新检查回复。设备会收到原回复，不重复发送通知、气泡和流式正文。
- 在派发写操作前明确失败的回合可用相同编号重试，原用户消息会被复用。可能已派发写入、进程中断且未结算、或旧版历史能证明已接收但无可靠结果时，阻止自动重跑，需先核对原操作。旧记录已删除或撤回时不会返回旧正文。
- [定向跨设备请求](../../src/modules/devices/infrastructure/crossDeviceOrchestrator.ts) 从来源设备、主人、Agent、会话和请求编号生成稳定的任务 ID，复用已有任务记录。原目标或指令不同的同编号请求会被拒绝。定向任务记录不保存附件，同一指令更换附件时须使用新编号。任务仍在执行时需查询任务记录。
- [提醒工具](../../src/modules/kernel/infrastructure/jarvisBuiltinTools.ts) 另按请求和规范化参数去重，保留首次确定的到期时间及原 QQ 幂等键。缺少请求 ID 或使用新编号时仍按新回合处理。语音使用生成的回合 ID，两次独立录音不会因转写内容相同而合并。

## 迁移和限制

SQLite v5 在 `config.dataDir/jarvis-unified.sqlite` 新增 `owner_turn_requests`，只存标识和输入摘要、状态、时间及消息和审批引用。请求记录保留以阻止旧请求重新执行，现阶段没有自动清理期限。升级前应通过 SQLite 联机备份或在服务停止后备份数据库及同目录的 WAL 配套文件。

已在临时库用 `e30e5b2` 的存储模块依次验证 v3 建库、升级 v5、旧模块复开和新版复开，四次均可追加消息并读取先前记录。旧模块忽略新表，回滚期间不具备新版本的请求去重能力。验证范围限于 SQLite 模块。该机制也不能替外部工具确认已派发但未收到回执的动作。
