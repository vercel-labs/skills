# NostrMCPProxy Pattern

Bridge existing MCP clients to ContextVM servers without modifying client code.

## Use Cases

- Connect Claude Desktop to ContextVM servers
- Use existing MCP clients with Nostr-based servers
- Add Nostr support without client modifications

## Architecture

```
MCP Client (stdio) <---> NostrMCPProxy <---> ContextVM Server (Nostr)
     (Existing)          (Bridge)            (Remote)
```

## Example: Claude Desktop Integration

```typescript
import { NostrMCPProxy } from '@contextvm/sdk';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

async function main() {
  const proxy = new NostrMCPProxy({
    // Host transport - client connects here
    mcpHostTransport: new StdioServerTransport(),

    // Remote server configuration
    nostrTransportOptions: {
      signer: new PrivateKeySigner(clientKey),
      relayHandler: new ApplesauceRelayPool(relays),
      serverPubkey: 'remote-server-pubkey',
    },
  });

  await proxy.start();

  // Proxy runs until interrupted
  process.on('SIGINT', async () => {
    await proxy.stop();
    process.exit(0);
  });
}

main();
```

## Configuration in Claude Desktop

```json
{
  "mcpServers": {
    "cvm-bridge": {
      "command": "bun",
      "args": ["run", "/path/to/proxy.ts"]
    }
  }
}
```

## Multiple Server Support

Create a proxy that can route to different servers:

```typescript
// Route based on environment or configuration
const targetServer = process.env.TARGET_SERVER_PUBKEY;

const proxy = new NostrMCPProxy({
  mcpHostTransport: new StdioServerTransport(),
  nostrTransportOptions: {
    signer,
    relayHandler,
    serverPubkey: targetServer,
  },
});
```

## CEP-75 Identity Limits

- Passing `nostrTransportOptions.authorization` enables CEP-75 on the proxy's client transport (`proactive: true` or reactive `-32044` handling runs automatically). `NostrMCPProxy` constructs that transport internally (`withClientPayments(new NostrClientTransport(...))`) and keeps it **private**, so you **cannot** call `await transport.authorize()` through `NostrMCPProxy`. Once the user declines a prompt, refusal stays latched until the proxy restarts. If you need an explicit sign-in button or manual re-authorization, construct and connect a `NostrClientTransport` yourself instead of `NostrMCPProxy`.
- CEP-75 binds **one transport key to one identity** per server. A single `NostrMCPProxy` transport key cannot act as several different end users on the same server; give each user identity its own client transport key (or don't mix identities on one proxy).
