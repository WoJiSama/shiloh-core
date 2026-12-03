# Shiloh Core 统一 SQL 存储 v1

Phase 1 以 `UnifiedStoragePort` 固定工作记忆、长期记忆和承诺账本的语义。SQLite 是首个实现。离线导入和兼容桥通过同一个接口写入，Phase 2 按角色绑定逐步接入现有运行时。[路线图](../roadmap/jarvis-evolution-roadmap.md) · [存储契约](../../src/contracts/unifiedStorage.ts)

## 25 套旧存储的收敛映射

表中 Redis Key 使用源码中的逻辑名，独立运行时可能再加部署前缀。文件路径以旧插件或归档配置的数据目录为基准。迁移以已核验的角色、场景和来源身份写入，缺来源证明的内容保留在只读归档。摘要从保留的消息重建，以数据库分配的 `seq` 校验覆盖范围。

| # | 旧存储 | 原 Redis Key 或文件 | SQL 落点与转换 |
|---:|---|---|---|
| 1 | 文本对话历史 | `group_user_message_history:<group>:<user>`、`data/AItools/user_history/<group>_<user>.json` | `working_messages`，Redis 和文件副本按来源去重 |
| 2 | Core 会话历史 | `agent:history:v1:{catalog,state:<id>,cleanup}` | `working_sessions` + `working_messages`，按绑定保留平台消息 ID 和撤回约束 |
| 3 | QQ 原始消息归档 | `data/message_archive/{group,private}/<id>/<date>.ndjson` | `working_messages`，只提取可验证且仍可用的消息，完整归档留作核验 |
| 4 | 回合连续性 | `blchat:turn_continuity:<group>:<user>[:<bot>]`、`blchat:turn_continuity_v2:*`、`blchat:turn_continuity_v3:*` | `working_sessions.metadata_json`，从当前绑定的有效消息重建 |
| 5 | Core 会话主线 | `agent:conversation-memory:v1:{catalog,state:<id>,cleanup}` | `working_sessions.active_summary`、`summary_through_seq`，用 `version` 提交 |
| 6 | 旧群中期摘要 | `data/midterm_memory/group/<group>.json` | `working_sessions.active_summary`，按来源消息和覆盖水位重算 |
| 7 | 人物事实和隐私规则 | `shiloh:person-memory:v1:identities`、`shiloh:person-memory:v1:<bot>:<persona>:{scope,person:<user>[:entry:<id>]}` | `long_term_memories` 的 `person_fact`、`preference`、`relationship` 与 `memory_redactions` |
| 8 | Core 文本抽取人物资料 | `agent:person-memory:text:v1:{catalog,batch:<id>,cleanup}` | `long_term_memories(person_fact)`，按原发言者、主体及场景去重，与 `memory_redactions` 联查 |
| 9 | Core 群记忆 | `agent:group-memory:v1:{catalog,state:<id>,cleanup}` | `long_term_memories(knowledge)` + `memory_redactions`，分条保留群内证据 |
| 10 | 旧记忆引擎的实体、别名、事实 | `ytbot:mem:g:<group>:{entities,alias,facts}` | `long_term_memories` 的 `person_fact`、`relationship`，从证据和标签重建别名视图 |
| 11 | 旧记忆引擎的群知识和工作流模板 | `ytbot:mem:g:<group>:{knowledge,workflows,pending-extractions,meta}` | `long_term_memories(knowledge)` 收录已核验知识和模板，抽取游标按 `working_messages.seq` 重建 |
| 12 | 跨天情节记忆 | `data/episodic/<group>.ndjson`，亦可配置目录 | `long_term_memories(episode)`，保留事件时间和回复归属 |
| 13 | 旧文件语义记忆 | `data/semantic_memory/group/<group>.ndjson`、`data/semantic_memory/redactions/<group>.json` | `long_term_memories(semantic_chunk)` + `memory_redactions`，先执行来源过滤 |
| 14 | Core 语义记忆和向量 | `agent:semantic-memory:v1:{catalog,state:<id>,vectors:<id>,vector-revision:<id>}` | `long_term_memories(semantic_chunk)`，携带向量、模型、来源和失效时间 |
| 15 | Cognition 证据图和自用笔记 | `agent:cognition:v1:<encoded-agent>` | `long_term_memories` 的 `cognition_node`、`self_note`，节点逐行写入，失效规则进入 `memory_redactions` 或在来源导出时执行 |
| 16 | Core 静态知识 | `agent:static-knowledge:v1:*` | `long_term_memories(knowledge)`，按绑定和原证据保留 |
| 17 | 旧知识库文档 | `plugins/shiloh-plugin/database/knowledge-db.ndjson` | `long_term_memories(knowledge, semantic_chunk)`，维持明确的文档访问范围 |
| 18 | 网页证据 | `agent:web-evidence:v1`、`agent:web-evidence:v1:revision` | `long_term_memories(knowledge)`，记录来源、隐私范围和 TTL |
| 19 | 仓库证据 | 仓库知识配置目录 `<repo-id>/{sync,memory}.json` | `long_term_memories(knowledge)`，保留 commit、文件和行号，在原权限范围内召回 |
| 20 | 全局风格学习 | `plugins/shiloh-plugin/data/global_style_learning/style_memory.json` | Persona Extension 的 `long_term_memories(self_note)` 接缝，按可信角色和来源选取 |
| 21 | 场景表达学习 | `ytbot:expression:<group>`、`agent:expression:v1:{scene,role}:<hash>` | Persona Extension 的 `long_term_memories(self_note)`，区分场景和角色规则 |
| 22 | 人格反馈 | `plugins/shiloh-plugin/data/persona_feedback/[scoped/<hash>/]{feedback.jsonl,summary.json}` | Persona Extension 的 `long_term_memories(self_note)`，摘要由可核验反馈重建 |
| 23 | 群承诺和延期动作 | `bl-chat:commitment:{detail:<id>,pending:list,faillog,lock,cleanup:*}`，详情内含 `deferredAction` | `unified_commitments` 的 `reminder`、`recurring_task` 或 `deferred_action`，保留绑定证明，重建到期索引 |
| 24 | 委托记忆 | `bl-chat:delegated:<group>`、`bl-chat:delegated:v2:<encoded-scope>`、`bl-chat:delegated:v2:cleanup` | `unified_commitments(delegated_note)`，保留托付原话和创建者。无到期时间使用 `Number.MAX_SAFE_INTEGER` |
| 25 | QQ 提醒 | `bl-chat:reminder:{detail:<id>,pending:list,lock,facts:*}` | `unified_commitments(reminder)`，独立核验带 `extra_action` 的记录后映射为 `deferred_action` |

## Owner 与 Public 隔离

`agentId` 由受信任的角色绑定解析。场景主键为 `trustDomain:encode(agentId):scopeKind:encode(scopeId)`。接入多平台时用绑定或平台命名空间区分相同的原始会话 ID。兼容桥把验明对端属于 Owner 的私聊放入 `owner`，把群聊、普通私聊和普通通道放入 `public`。Owner 和设备目标要求经过认证的 Owner 创建者。

长期记忆在同一 agent 内允许 Owner 读取两个信任域。Public 查询在当前域内按精确场景召回，跨场景召回要求条目标记 `portable` 且查询显式开启。人物事实兼容桥只允许普通敏感级别、本人在群内自述且无其他相关人的姓名、兴趣或偏好成为可携带事实。消息流和承诺到期执行分别按完整场景与绑定授权。

遗忘规则以 `(agent_id, subject_id, scope_key)` 标识。规则同时匹配条目的主体和来源作者，并检查存储场景及 `provenance.sourceScopeKey`。`disabled` 阻止匹配场景内的新增和召回，`erased_before_at` 阻止删除前的历史消息经迟到抽取或再导入复活。`scopeKey: null` 表示该 agent 对该用户的全局规则，SQLite 用空串编码这一主键值。Group A 的规则仅撤销 A 的匹配证据，Group B 的独立证据依然可召回，从模型上消除一人禁用导致全服盲化。

兼容桥在同一存储端口串行提交同一用户的隐私命令，先推进水位，再执行遗忘清理。Phase 2 由 SQL 写事务校验擦除规则，并同步删除工作消息、重算受影响的摘要、情节和向量投影。导出时按原规则处理逐条撤回、精确文本墓碑和多方参与者，V1 快照携带可映射为场景或全局的规则。[域规则](../../src/modules/storage/domain/unifiedStorageDomain.ts)

旧 Cognition 把节点、证据和处理状态放在同一 16 MiB JSON 值里，每次更新都经过整键读改写与容量校验。触顶后，追加型更新会持续拒绝。行级写入使单个节点的增长和修订独立提交，按场景限制活跃条数与 TTL，优先归档低重要度和过期内容，并按保留期清理已归档数据。删除投影保留最小墓碑以拦住迟到数据。

## 关系型 Schema 与方言迁移

| 表 | 主键、关键列与索引 |
|---|---|
| `working_sessions` | `scope_key` 主键。保存 `last_seq`、`summary_through_seq`、`version` 及 `metadata_json` |
| `working_messages` | `id` 主键，`scope_key` 外键。唯一 `(scope_key, seq)` 及非空 `(scope_key, platform_message_id)`，按场景读序列，按作者和到期时间清理 |
| `long_term_memories` | `id` 主键，按 agent、场景、生命周期、主体和可携带性建索引。保留 `provenance_json`、`tags_json`、`supersedes_id`、`embedding_json` 和 `version` |
| `memory_redactions` | `(agent_id, subject_id, scope_key)` 主键。保存禁用位、擦除水位和更新时间 |
| `unified_commitments` | `id` 主键，非空 `(agent_id, idempotency_key)` 唯一。索引待执行时间、租约到期时间和创建者。行内保存风险、状态、执行证明、尝试次数和 `version` |
| `schema_migrations` | `version` 主键，记录迁移名和 `applied_at`。每个后端独立记录已经验证的 schema 版本 |

| 字段或操作 | SQLite v1 | PostgreSQL | MySQL 8 |
|---|---|---|---|
| ID、正文、范围和状态 | `TEXT`，枚举用 `CHECK` | `text` + `CHECK` | 索引 ID 用经过长度核验的 `VARCHAR` 和二进制比较，正文用 `TEXT` 或 `LONGTEXT`。超长规范范围键保留原文，索引使用 `BINARY(32)` 摘要并核验原值 |
| 毫秒时间、序列、版本、计数 | `INTEGER` | `bigint` | `BIGINT` |
| 禁用、可携带 | `INTEGER`，限制 0/1 | `boolean` | `BOOLEAN` 加 0/1 校验 |
| 置信度、重要度 | `REAL` | `double precision` | `DOUBLE` |
| 附件、来源、标签、参数和结果 JSON | `TEXT` | `jsonb` | `JSON` |
| `embedding_json`、`embedding_model` | JSON 向量与模型标识，应用层有界候选检索 | 按模型和维度回填 `vector(N)`，余弦索引用 `USING hnsw (embedding vector_cosine_ops)` | 先用 `JSON` 和应用层向量打分，保留统一检索契约 |
| 非空唯一索引、到期和租约索引 | 部分索引 | 部分索引 | 可空键使用复合唯一索引，调度使用 `(status, schedule_at)` 与 `(status, lease_until)` |
| 消息序列分配、租约领取 | 短事务 `BEGIN IMMEDIATE`，WAL 支持并行读 | 对会话行加锁分配序列，领取使用 `SELECT … FOR UPDATE SKIP LOCKED` 后同事务更新 | InnoDB 使用会话行锁或 `FOR UPDATE SKIP LOCKED`，按索引扫描可领任务 |
| 乐观锁与 schema 版本 | 按 `version` 有条件更新，事务内登记 DDL | 复用版本比较及事务内 DDL 登记 | 复用版本比较，DDL 按可重跑步骤执行并在核验后登记 |

滚动摘要提交检查 `expectedVersion` 和覆盖序列，冲突后重读新水位。长期检索先按 agent、场景、隐私规则和生命周期筛候选，再融合统一 CJK/ASCII BM25 与同模型向量分数。方言切换保留全局擦除规则、行 ID、覆盖序列、租约状态及执行证明，以相同画像读结果与到期领取结果验收。[SQLite 迁移 DDL](../../src/modules/storage/infrastructure/sqliteMigrations.ts)

## 风险分级与设备节点接入

| 等级 | 策略 | 账本状态 |
|---|---|---|
| `L0_READ` | 已授权能力的只读状态查询 | 可进入 `pending`，领取后保留执行结果 |
| `L1_SAFE_WRITE` | 已授权、可逆的低风险写入，如保存普通提醒、委托便签或修改可恢复设置 | 可进入 `pending`，幂等登记及执行 |
| `L2_CONFIRM_REQUIRED` | 高风险、不可逆、需审批的对外动作及尚未分级的设备能力 | `awaiting_approval`，Owner 审批后进入 `pending` |

节点经配对凭据和加密连接注册 MCP 能力，中心端按设备身份、工具版本和参数授权审批。派发 worker 调用 `claimDue` 领取，随后 `beginExecution` 持久化 `pre_dispatch_proof_sha256`，绑定任务 ID、目标、动作内容和本次租约尝试。只有确认进入 `executing` 才调用节点。使用稳定的设备请求 ID 和幂等键与节点回执关联，同一次定期任务触发共享该次执行标识。

明确成功调用 `complete`，确认尚未产生副作用的失败可走 `fail` 和受控重试。连接中断、回执丢失或 `executing` 租约超时进入 `unknown`，调度器排除该状态，由值班端根据节点回执核销。`claimed` 租约过期则可归还待执行队列。[桥接实现](../../src/modules/storage/infrastructure/unifiedStorageAdapters.ts)

## 离线快照与 Phase 2 灰度

V1 快照是带 `version: 1` 的 JSON 对象。导出器按映射表生成可选数组 `workingMessages`、`personFacts`、`groupKnowledge`、`episodes`、`semanticChunks`、`redactions`、`commitments` 和 `delegatedMemories`。记录使用统一端口字段及稳定 `id`，长期记忆和承诺以 `createdAt` 保留原时间。长期记忆携带结构化来源，擦除规则携带规范 `scopeKey` 或 `null`，承诺携带来源 `status` 和风险级别。导出器把撤回、终态及可能已经派发的状态保留下来供核验或筛除。历史摘要随灰度重建。[快照类型与导入实现](../../src/modules/storage/infrastructure/unifiedStorageImporter.ts)

```sh
npm run backend:build
node scripts/migrate-to-unified-sqlite.mjs --preview --input snapshot.json
node scripts/migrate-to-unified-sqlite.mjs --apply --input snapshot.json --plan-hash <sha256> --db candidate.sqlite
```

预览校验结构、主键及幂等键，报告每层有效和跳过次数，并对对象键排序后的整个快照计算 SHA-256，保留数组顺序。如果某个任务已有终态或可能派发的记录，预览也会跳过同 ID 或幂等键的陈旧副本。同一任务的副本风险级别冲突时保留 L2 审批约束。apply 核对已审阅的哈希，拒绝无效的隐私规则，先合并擦除水位和禁用位，再写工作消息、长期条目和可调度承诺。回执记录新增、已存在和命中擦除规则的数量。若中途失败，以同一快照补齐已提交前缀后的剩余记录。SQLite apply 由集成构建中的 `sqliteUnifiedStorage.js` 提供 `createSqliteUnifiedStorage({ filename })`。[CLI](../../scripts/migrate-to-unified-sqlite.mjs)

1. **双写校验**。由绑定解析器统一分配 agent 和目标场景，以离线、暂停调度的候选库完成快照回灌。运行时双写同一消息、事实、隐私变更和任务 ID，保留单一派发端。按每个绑定比对数量、来源、擦除规则、序列、到期任务和 `unknown` 状态，包含两群同一用户及 Owner 私聊。
2. **读切换**。按 agent 和场景开启 SQL 读，先核验 Owner 私聊与测试群的隔离、召回、摘要水位和撤回，再切换调用方。承诺 worker 先停止旧领取、核对已领取租约并归集不确定动作，再启用 SQL 领取。回退时继续校验隐私规则和派发权归属。
3. **下线旧 Redis 键空间**。验收覆盖迟到写入、回滚和保留期后，冻结旧写入，保存经核验的只读归档与导入回执。按已比对的前缀下线旧键及定时扫描器。
