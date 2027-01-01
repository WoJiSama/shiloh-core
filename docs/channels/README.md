# 渠道接入

Hespera 的插件 API 仍为版本 2。渠道通过独立的 [ChannelAdapterV1](adapter-v1.md) 契约转换消息和声明式卡片。QQ OneBot 在现有连接内复用同一入站解码器；群聊、好友聊天、图片与引用处理仍由 QQ 插件负责。

示例渠道默认关闭。启用前，先准备一个至少 32 字节的随机密钥，将其以无填充 Base64URL 编码写入本机环境配置。示例网关使用 `SHILOH_CHANNEL_EXAMPLE_KEY` 接收同一密钥，并以 `SHILOH_CHANNEL_EXAMPLE_HUB` 指定 Hub 源地址。运行 `node plugins/channel-example/gateway.mjs`，它默认监听本机 4100 端口。

在 Hub 配置 `SHILOH_CHANNEL_EXAMPLE` 为 JSON 对象，包含 `endpoint`（本机示例为 `http://127.0.0.1:4100/delivery`）、`signingKey`、`accountId`、`conversationId`、`senderId`。本机示例中后两项填同一值。重启 Hub 后，通过已授权的控制台调用 `POST /api/channels/approval/send`，提交 `source: "channel-example"`、`taskId` 和 `approvalId`。在网关终端中输入 `approve <消息 ID>` 或 `reject <消息 ID>` 模拟点击。

[审批回调](approval-callback.md) · [安全边界](security.md) · [English](README.en.md)
