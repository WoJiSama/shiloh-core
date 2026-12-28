# 新设备端接入与恢复

R5 保留原 C# 伴侣和 Node 节点。新桌面使用独立的 `/ws/devices/v2`，仅向自己核验过的私有 Hub 登记。Hub 的逻辑节点只描述本进程或容器。物理宿主机必须另行授权。

## 接入

1. 同机使用已登录的控制台回环入口。跨机优先配置 `SHILOH_PUBLIC_ORIGIN`。部署反代时同时设置 `SHILOH_TRUSTED_PROXY_ORIGIN` 和 `SHILOH_TRUSTED_PROXY_IP`，由指定代理覆盖 Host、X-Forwarded-Host 和 X-Forwarded-Proto，使用同一 HTTPS 来源。没有可信入口时，控制台可用的回环地址优先于 `SHILOH_LAN_TLS_ORIGIN`。局域网候选必须与本机网卡匹配且具备有效证书。没有可用入口则停止签发。不得用关闭证书检查解决连接失败。
2. 在控制台的设备页签发邀请，打开 `shiloh://` 链接或在新设备选择下载的 JSON。也可将引导 JSON 通过本机标准输入传给首个 `shiloh-desktop --bootstrap-stdin` 进程。桌面凭据存在系统凭据库，WebView 不接收凭据。主人在中台核对设备显示的六位数字后同意或拒绝。邀请三分钟失效，一次领取后即销毁秘密。登记响应丢失时核对并拒绝旧的待确认项，重新签发邀请即可。
3. Linux 预授权须在控制台单独确认。仅在可信的私有终端内，在已有 Agent 运行包的根目录执行生成的命令，避免命令历史与终端录制留存敏感内容。脚本接受标准输入，登记后常驻。再次启动用 `node scripts/host-agent.mjs`。本机状态目录在 XDG_STATE_HOME 或用户的 .local/state 下，仅当前用户可读。任何情况都仅支持状态与回执。
4. 主人撤销设备后相应连接断开，未确认执行转入核实。恢复备份后旧授权和未领邀请失效。请检查原执行记录，再重新登记。不得自动重放可能已有副作用的作业。

## 桌面运行与权限

`clients/desktop-tauri/ui` 内运行 `npm ci`、`npm run typecheck`、`npm test` 和 `npm run build`。原生端测试命令为 `cargo test --manifest-path clients/desktop-tauri/src-tauri/Cargo.toml`。打包步骤见 [发行检查](DESKTOP-RELEASE.md)。托盘和全局快捷键可唤起窗口。剪贴板监听默认关闭，截图仅响应当前窗口显式请求，系统未提供来源时显示 Unknown。离线工具数据留在本机，导入皮肤须是白名单字段组成的有限 JSON。

本地设备应用数据目录的 `devices/<deviceId>/grants.json` 只允许本机用户维护。默认不存在，客户端只通告状态与回执。收紧权限时移除对应条目，重新连接以刷新协商。采集授权示例的失效时间为 0，启用时由本地用户按毫秒填写实际到期时间。

```json
[{
  "workspaceId": "ws-demo",
  "profileId": "local",
  "sessionId": "session-1",
  "root": "/home/operator/exports",
  "records": "approved.jsonl",
  "exportMessages": false,
  "expiresAt": 0
}]
```

只准使用专门导出的普通 JSONL，不允许上传共享数据库。索引和正文使用不同游标。正文须同时获得工作区和本机授权，保留公开用户与助手文本。单行最大 64 KiB，批次最多 32 条或 128 KiB。异常记录停在原游标。收到持久确认前重新读取时必须与原授权和证据摘要一致，否则停止同步。会话消费者未注册时 Hub 拒绝派发采集任务。

本地一次性 CLI 授权另需 `codex` 对象，包含 `executable` 绝对路径、可执行文件 `sha256`、官方会话 UUID `session`、预授权的 `executionId` 和本机批准的纯文本 `prompt`。只接受固定只读启动参数，外部不能指定程序、路径、命令行或登录凭据。绑定本机默认登录档案，不改认证文件。此项需核验实际 CLI 版本与网络边界后启用。中止、超时、异常退出或缺少完整的原生完成事件均按未知处理。
