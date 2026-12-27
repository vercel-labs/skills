# Stateless Mode

Skip the MCP initialization handshake for faster connections.

## How It Works

Standard mode:

1. Client sends `initialize` request
2. Server responds with capabilities
3. Client sends `notifications/initialized`
4. Normal operations begin

Stateless mode:

1. Client emulates server's initialize response locally
2. Normal operations begin immediately

## When to Use

✓ Good for:

- Serverless functions
- Short-lived connections
- Known server configurations
- High-frequency connections

✗ Avoid for:

- Unknown server capabilities
- Servers requiring initialization
- Complex capability negotiation

## Configuration

```typescript
const transport = new NostrClientTransport({
  signer,
  relayHandler,
  serverPubkey: SERVER_PUBKEY,
  isStateless: true,
});
```

## Limitations

- Server may reject stateless connections
- No capability negotiation
- Client assumes server capabilities
- **CEP-75 authorization:** `initialize` is emulated locally and never reaches the server, so stateless mode does not bind the transport key during connect. Pass `authorization` with `proactive: true` or call `await transport.authorize()` before CEP-41 `startOpenStream` (and before notifications from unbound keys, which a `required` server drops). Plain requests still trigger binding via `-32044`, and CEP-22 oversized requests establish a binding before sending frames.
