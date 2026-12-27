# Gateway Pattern

Use `NostrMCPGateway` to expose an existing MCP server to Nostr without modifying it.

## When to Use

- You have an existing MCP server that uses stdio transport
- You want to add Nostr accessibility without changing server code
- You need to decouple the core server from public network access

## Architecture

```
Nostr Client <---> NostrMCPGateway <---> Existing MCP Server
                     (Gateway)            (Stdio)
```

## Example

```typescript
import { NostrMCPGateway } from '@contextvm/sdk';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const gateway = new NostrMCPGateway({
  // Connect to existing server via stdio
  mcpClientTransport: new StdioClientTransport({
    command: 'bun',
    args: ['run', './existing-server.ts'],
  }),

  // Expose on Nostr
  nostrTransportOptions: {
    signer: new PrivateKeySigner(gatewayKey),
    relayHandler: new ApplesauceRelayPool(relays),
    isAnnouncedServer: true,
    allowedPublicKeys: [trustedClient],
  },
});

await gateway.start();
```

## Security Benefits

- Core server runs in isolated environment
- Gateway handles all Nostr-specific concerns
- Add access control at gateway layer
- Easy to swap or upgrade either component

## Identity and CEP-75

A gateway bridges clients onto new transport connections. With CEP-75 (transport key authorization):

- Each CEP-75 client `NostrClientTransport` holds **one transport key bound to at most one identity per server**. A shared client transport cannot represent many distinct end-user CEP-75 identities at once; use one client transport key per user identity (and bind each to its identity).
- `params._meta.clientPubkey` seen by the inner server is the **gateway's per-connection transport key**, not the end user's key, unless the end user's identity is propagated explicitly. CEP-75 `params._meta.authPubkey` is the **user identity of the binding** and is stripped of client-spoofed values by CEP-75 transports — don't pass raw client `_meta.authPubkey` through a non-CEP-75 hop and treat it as verified.
