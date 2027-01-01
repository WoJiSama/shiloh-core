# Channel integration

Hespera uses plugin API version 2. Channels implement the independent [ChannelAdapterV1](adapter-v1.en.md) contract for messages and declarative cards. The QQ OneBot connection shares its inbound decoder with the adapter. The QQ plugin owns group and friend messages, attachments, and replies.

The example channel starts disabled. Generate a random 32-byte signing key encoded as unpadded Base64URL. Give the local gateway the key in `SHILOH_CHANNEL_EXAMPLE_KEY` and the Hub origin in `SHILOH_CHANNEL_EXAMPLE_HUB`. Run `node plugins/channel-example/gateway.mjs` to start the loopback gateway on port 4100.

Set the Hub environment variable `SHILOH_CHANNEL_EXAMPLE` to a JSON object with `endpoint` (`http://127.0.0.1:4100/delivery` for the example), `signingKey`, `accountId`, `conversationId`, and `senderId`. Use the same value for the last two IDs in the example. Restart the Hub, then send an authorized console request to `POST /api/channels/approval/send` with `source: "channel-example"`, `taskId`, and `approvalId`. Enter `approve <message ID>` or `reject <message ID>` in the gateway terminal to simulate a click.

[Approval callback](approval-callback.en.md) · [Security](security.en.md) · [简体中文](README.md)
