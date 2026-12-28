# Channel security

Use HTTPS for remote gateways. HTTP is available for local loopback development. Derive the sender and original conversation from an authenticated native event. One-click approval is limited to the configured owner's direct conversation. Group events and forwarded cards carry no approval authority.

Tickets and delivery bindings live in Hub memory. Restarting the Hub or disabling the channel revokes outstanding tickets. SQLite retains the nonce and its expiry. Keep tickets, signatures, shared keys, and complete callback payloads out of logs.

The example gateway listens on loopback and uses terminal input to simulate native clicks. Run custom channel gateways in separate processes and configure a fixed HTTPS delivery endpoint in the Hub.
