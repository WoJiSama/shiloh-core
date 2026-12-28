# Approval callback

After a real button interaction, the gateway posts the original JSON bytes to `POST /channel/v1/<source>/action`. Use `application/json` and a body of at most 4096 bytes.

- `x-shiloh-channel-timestamp` is a 13-digit Unix timestamp in milliseconds. The host allows 60 seconds of clock skew.
- `x-shiloh-channel-signature` is unpadded Base64URL HMAC-SHA256. Use the registered gateway key and sign the prefix `shiloh:channel-callback:v1\n<source>\n<timestamp>\n` followed by the exact body bytes.
- The adapter projects the original direct conversation, sender, event message ID, original card message ID, ticket, and `forwarded: false`.

The Hub signs separate approve and reject tickets with one shared nonce. It verifies the selected ticket with an independent key and checks the delivery, account, conversation, sender, five-minute expiry, and current approval. The first valid decision returns `{"ok":true}`. That decision and the SQLite nonce claim commit in one transaction. Later decisions and replays fail.
