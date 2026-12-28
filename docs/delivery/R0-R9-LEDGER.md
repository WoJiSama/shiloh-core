# Shiloh v2.2 交付账本

基线 `main` · `d2227a538f5185075d7354636c10b716dc8df396`

演进分支 `feat/shiloh-platform-r0-r9`。仅在本地实施与验证。原工作区的 Git 元数据只读，使用从该基线导出的完整本地 bundle 创建独立仓库。无远程配置。工具链为 Windows、Node 24.14.0、npm 11.9.0 和 TypeScript 5.9.3。

每一行的数字分别列出通过、失败、跳过。测试进程退出码必须为 0。环境条件不满足的用例单列。阶段提交先用唯一提交主题定位，下一次更新回填实际 SHA，避免要求 Git 提交包含自身哈希。

## R0 · 执行与恢复安全

提交 `fix(r0): isolate execution authority and freeze uncertain outcomes`。覆盖 R0、E18、E25、E13 的恢复要求、E16 的宿主撤销和遗忘、E3 的审批领取事务、D18 与 4.4 的首批必过集。

在原始基线的编译副本上使用内存 SQLite 和本地合成流复现四项缺陷。日程轮询将已批准的动作记为完成，主体遗忘将执行中和待核实的动作都覆盖为取消，两个含错误的流产生成功结束标记，同一批次的两台设备只剩后授权的一台。

| 修复 | 生产路径与新增测试 |
| --- | --- |
| 领取 | `commitmentRouting`、`sqliteMigrations` v9、`sqliteCommitmentStore`、`agentKernel`、事件总线、两个独立工作器、主人桥与设备适配器。按生产者和风险分类，批准与领取按版本原子写入。未开始的过期审批须重新确认，已开始且无回执的执行冻结。事件通知消费前复核规则。见 `r0CommitmentSafety`。 |
| 结算 | `sqliteUnifiedStorage` 与承诺存储共享事务内擦除逻辑。普通结算不接受待核实记录。独立 `reconcile` 仅接收确定终态、预期版本、核实人、来源和证据摘要。遗忘清除正文与回传结果，保留必要的关联与证明。 |
| 模型 | `sseStreamParser`、`openaiStreamingProvider`、`standaloneModelPool`、`agentKernel`。流错误不可逆，拒绝损坏和未完成的流。首轮兼容重试和一次 429 换号共用最多四个物理请求及同一期限，默认 120 秒。首个有效分片后、工具轮和审批续跑禁止透明重试。见 `r0Streaming`、`agentKernel`。 |
| 租约 | `sqliteRemoteOpsStore`、`taskLeasePolicy`、`remoteOpsTools`、内核与设备网关。旧调用按设备隔离，父任务下另需独立子任务、执行主体、设备、工作区和代次。见 `r0DeviceLease`、`remoteOpsAndTaskLease`。 |
| 恢复 | `scripts/core-recovery.mjs`、设备存储与 OTA、[停机流程](RECOVERY.md)。配置、持久状态和恢复材料按清单校验。恢复到全新目录，撤销注册和租约，冻结未核实工作，隔离旧 Redis 和游戏发送授权。见 `r0Recovery`。 |

| 实跑命令 | 结果 |
| --- | --- |
| `npm run backend:typecheck` | 两个 TypeScript 工程通过 |
| `npm run test:boundaries` | 通过 |
| `npm run test:must-pass` | 53 / 0 / 1，5 个文件。Redis RDB 的附加环境测试缺少官方校验器 |
| `node --test --test-name-pattern="snapshot revision" tests/turtleSoupConsole.test.js` | 1 / 0 / 0。首轮全量出现 Windows 备份复制临时锁，单独复跑通过。对测试中的外部写入增加限时 EBUSY 重试，保留写成功、409 和文件原文三项检查 |
| `npm run test:portable` | 5,945 / 0 / 19，共 592 个测试文件。17 项需具备进程总内存隔离的 JS 运行器，1 项需文件符号链接权限，1 项需 Redis 官方校验器 |
| `node --input-type=module` 本地恢复复核 | 用生产配置、凭据封装和统一存储 API 写入合成资料，执行 backup、verify、restore 后用相同 API 在新目录回读。配置、合成密钥、记忆和任务冻结四项断言通过 |
| `git diff --cached --check` | 通过 |

限制与操作选择：旧 v1 客户端无 `unknown` 枚举，以未完结状态和“待核实”摘要显示，Hub 保留事实。离线快照要求所有写入者已停止，恢复后未决计划一并冻结，避免重放快照后的副作用。真实 Redis RDB、真实设备与外部模型未联机验收。未部署或推送。
