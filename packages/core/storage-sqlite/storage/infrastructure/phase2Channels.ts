export const CHANNELS_SQL = `
  CREATE TABLE channel_action_nonces (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
  CREATE INDEX channel_action_nonces_expiry ON channel_action_nonces(expires_at);
`
