# ChannelAdapterV1 contract

- `inbound` accepts unknown data and returns a validated `message`, `action`, or `null`. Account, conversation, and sender IDs are transport data. The host establishes identity from the configured account and a verified event.
- `outbound` receives a target, a message or card, and an `AbortSignal`. A native delivery confirmation returns `sent` and the native message ID. Failed or uncertain delivery returns `failed`.
- Cards contain a title, body, and action labels. Preserve the opaque ticket supplied by the Hub.
- Standard OneBot supports verified text messaging. It can render a card with no actions as plain text. The QQ adapter advertises `supportsActions: false` because standard events lack authenticated button provenance.

See `plugins/channel-example/index.ts` for a minimal implementation and `packages/plugin-sdk/contracts/channelAdapterV1.ts` for the host contract.
