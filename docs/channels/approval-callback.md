# 审批回调

网关收到真实按钮事件后，向 `POST /channel/v1/<source>/action` 发送原始 JSON 字节。使用 `application/json`，请求体最大 4096 字节。

- `x-shiloh-channel-timestamp` 为 13 位毫秒时间戳，容忍 60 秒时差。
- `x-shiloh-channel-signature` 为无填充 Base64URL 的 HMAC-SHA256。以网关注册的共享密钥，对 `shiloh:channel-callback:v1\n<source>\n<timestamp>\n` 前缀和原始请求体顺序签名。
- 载荷经适配器解析后，须提供当前原始私聊、发送者、事件消息 ID、卡片原始消息 ID、票据与 `forwarded: false`。

宿主为同意和拒绝各签一张票据，两张票据共用一个 nonce。宿主使用独立密钥验证所选票据并核对送达记录、账户、会话、发送者、五分钟时效和当前审批状态。首个有效决定返回 `{"ok":true}`。决定与 SQLite nonce 认领在同一事务提交，之后的同意、拒绝或重放均会被拒绝。
