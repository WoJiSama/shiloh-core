# 模型路由与订阅额度

## API 轨

主对话默认使用 `SHILOH_API_STRATEGY=CacheFirst` 和 `SHILOH_API_STICKINESS=Session`。策略还支持 `Balance` 与 `PerformanceFirst`，按权重和在途数分配，后者也衡量首个有效分片的延迟。粘性可设为 `Agent`。冷却或额度不足会淘汰当前候选。一个工具回合固定使用同一个后端。未携带会话范围的兼容客户端沿用原有加权选择。

CacheFirst 的瞬态原地重试上限为两次。明确的 429 优先改选健康渠道，切换至多一次。所有网络尝试，包括图像或参数兼容重发，共享四次实际请求与最短截止时间。发生任意有效输出、工具副作用或协议错误时终止，保留失败。冷却至少 60 秒，遵循更长的 Retry-After。

控制台可选环境变量名或按地址密封的凭据。模型配置中的 `apiKeyEnv` 接受 `MODEL_KEY` 和 `$MODEL_KEY` 两种写法。内核调用时从当前进程的环境变量读取。服务管理器修改环境后通常需要重启进程。变更服务地址会清空输入的密钥和已有引用，必须显式提供新来源。

## 本机预算

由运行 Hub 的操作员在本机设置 `SHILOH_QUOTA_POLICIES`。这是 JSON 数组，最多 64 条策略。下例的限额与窗口起点仅用于说明格式。启用某条轨道后，该轨道只允许已登记的主对话 API 后端或订阅档案。旧安装未配置策略时沿用原本已授权的后端，额度未知，不自动按推测值增加执行权限或折算成令牌。

```json
[
  {
    "track":"api","provider":"example","baseUrl":"https://provider.example/v1","model":"general",
    "keyEnv":"MODEL_KEY","quotaSubjectId":"plan-a","modelGroup":"text",
    "windows":[{"kind":"minute","anchorMs":0,"limit":30,"cumulativeHeaders":true}]
  },
  {
    "track":"cli","provider":"codex","deviceId":"hub","profileId":"native",
    "quotaSubjectId":"plan-b","modelGroup":"jobs",
    "windows":[{"kind":"5h","anchorMs":1798416000000,"limit":10},{"kind":"weekly","anchorMs":1798416000000,"limit":40}]
  }
]
```

- `keyEnv` 只填变量名，密封凭据的绑定填空字符串。同一 URL、模型且没有环境名的渠道视作同一配额来源。相同订阅在不同设备使用同一 provider、quotaSubjectId、modelGroup 与窗口定义。窗口由可信的 UTC 起点按整分钟、五小时或七天划分。无法确认真实计量周期时，只能配置经核准的保守本地上限。滚动观测通过账本显式标为 rolling，不能用固定窗口伪造官方额度。
- 一次实际 HTTP 请求计一单位，断网无法确定上游是否收到时保守计一次估算。仅操作员确认供应商使用同窗累计请求数时，为其中一个窗口声明 `cumulativeHeaders`。只接受含 Date 的成功响应，读取 x-ratelimit-limit-requests、x-ratelimit-remaining-requests 和采用 Unix 秒的 x-ratelimit-reset-requests。仅当官方时间在目标窗口内且结束时间相差不超过 60 秒时确认该次覆盖。秒级容差不会合并两个窗口。其余响应保留本地计数。
- 一个 CLI 执行按一个作业单位预留。审批、并发锁、预留在同一事务。仅未派发的取消可以释放名额。已派发又失联或恢复时保留冻结额度，凭只读证据核实后转为估算。任务中心的「额度与档案」按各窗口的最小剩余比例推荐已核验档案。已批准的会话不会自动换主体。单个原生 Codex 登录环境只允许一个实测档案，其余配置只作为配额归属和调度候选。禁止订阅失败静默改用付费 API。
- 额度显示中的「可调度」仅表明本地账本允许预留的余量，未知或冷却时为零。需要供应商正式确认的计量单位、账号归属、重置语义与使用许可须逐版本复核。

## 设备能力

`SHILOH_CLI_CAPABILITIES` 接受本机管理员核准的记录数组，每项包含 deviceId、provider、version、capability、support、evidence。版本为三段数字，证据为本地验收记录 SHA-256。可用配对为 codex 与 managedHomePath、claude 与 CLAUDE_CONFIG_DIR、agy 与 agy_single_slot。支持状态取 supported、unsupported、unknown、temporarily_unavailable。没有证据默认未知。官方 Codex 原生只读续聊另由固定可执行文件与帮助参数探测，不能由这张表替代。

`SHILOH_AGY_INTENTS` 的每项仅含 deviceId、provider（agy）、version、profileId、revision。只有对应设备的精确版本已核准、进程空闲且专用文件未漂移才会返回意图。实际应用由 [Windows 设备端确认](DEVICE-PROFILES.md) 完成。这里没有任何官方登录态或自动安装能力。设备上报的 managed 表示本地配置与上次写入记录一致，无法据此确认 Hub 某个意图版本已应用。
