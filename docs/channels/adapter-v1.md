# ChannelAdapterV1 契约

- `inbound` 接收未知数据。按渠道协议校验后，返回 `message`、`action` 或 `null`。账户、会话与发送者 ID 只表示渠道提供的数据。宿主从配置的渠道账户与已验证的事件重新确认身份。
- `outbound` 接收指定会话、消息或卡片，以及 `AbortSignal`。渠道收到原生送达确认后，返回 `sent` 和对应消息 ID。失败或结果不明时返回 `failed`。
- 卡片包含标题、正文和动作标签。动作票据由 Hub 生成，适配器需按原样保留。
- 普通 OneBot 只提供经验证的文本消息。无动作的卡片可渲染为普通文本。普通聊天无法证明按钮来源，QQ 适配器因此声明 `supportsActions: false`。

最小实现与宿主契约分别在 `plugins/channel-example/index.ts`、`packages/plugin-sdk/contracts/channelAdapterV1.ts`。
