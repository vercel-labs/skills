---
name: client-dev
description: Build MCP clients that connect to ContextVM servers over Nostr. Use when creating clients, discovering servers, connecting to remote servers, handling encrypted connections, or implementing the proxy pattern for existing MCP clients.
---

# ContextVM Client Development

Build MCP clients that connect to ContextVM servers over the Nostr network.

## Quick Start

Connect to a ContextVM server:

```typescript
import { Client } from '@modelcontextprotocol/sdk/client';
import {
  NostrClientTransport,
  PrivateKeySigner,
  ApplesauceRelayPool,
  EncryptionMode,
} from '@contextvm/sdk';

const signer = new PrivateKeySigner(process.env.CLIENT_PRIVATE_KEY!);
const relayPool = new ApplesauceRelayPool(['wss://relay.contextvm.org']);

const SERVER_PUBKEY = 'server-public-key-hex';

const transport = new NostrClientTransport({
  signer,
  serverPubkey: SERVER_PUBKEY,
  encryptionMode: EncryptionMode.OPTIONAL,
});

const client = new Client({
  name: 'my-client',
  version: '1.0.0',
});

await client.connect(transport);

// Use the client
const tools = await client.listTools();
const result = await client.callTool({
  name: 'echo',
  arguments: { message: 'Hello' },
});
```

## Server Discovery

### Direct Connection (Known Pubkey)

Connect when you know the server's public key:

```typescript
const transport = new NostrClientTransport({
  signer,
  relayHandler: relayPool,
  serverPubkey: 'known-server-pubkey',
});
```

### Discovery via Announcements

Find servers broadcasting on the network:

```typescript
import { CTXVM_MESSAGES_KIND, SERVER_ANNOUNCEMENT_KIND } from '@contextvm/sdk';

// Query relays for server announcements
await relayPool.subscribe([{ kinds: [SERVER_ANNOUNCEMENT_KIND] }], (event) => {
  const serverInfo = JSON.parse(event.content);
  console.log(`Found server: ${serverInfo.serverInfo.name}`);
  console.log(`Pubkey: ${event.pubkey}`);
});
```

## NostrClientTransport Options

| Option               | Type                       | Description                                              |
| -------------------- | -------------------------- | -------------------------------------------------------- |
| `signer`             | `NostrSigner`              | Required. Signs all Nostr events                         |
| `relayHandler`       | `RelayHandler \| string[]` | Optional explicit operational relays                     |
| `serverPubkey`       | `string`                   | Required. Target server's public key                     |
| `discoveryRelayUrls` | `string[]`                 | Optional relay URLs for CEP-17 discovery lookups         |
| `encryptionMode`     | `EncryptionMode`           | `OPTIONAL`, `REQUIRED`, or `DISABLED`                    |
| `isStateless`        | `boolean`                  | Skip initialization handshake. Default: `false`          |
| `oversizedTransfer`  | `object`                   | CEP-22 oversized payload transfer configuration          |
| `authorization`      | `object`                   | CEP-75 user identity authorization for the transport key |
| `logLevel`           | `LogLevel`                 | Logging verbosity                                        |

### Oversized Transfer

`NostrClientTransport` supports CEP-22 oversized payload transfer automatically.

- enabled by default
- used when a request is too large for practical relay event limits
- also used when receiving oversized server responses
- usually requires no application-level logic

For stateless client-to-server flows, the transport may send `start`, wait for `accept`, and then continue automatically.

Example:

```typescript
const transport = new NostrClientTransport({
  signer,
  serverPubkey: SERVER_PUBKEY,
  oversizedTransfer: {
    enabled: true,
    thresholdBytes: 48_000,
  },
});
```

Disable it only when you explicitly do not want CEP-22 fragmentation:

```typescript
const transport = new NostrClientTransport({
  signer,
  serverPubkey: SERVER_PUBKEY,
  oversizedTransfer: {
    enabled: false,
  },
});
```

### Relay Resolution Order

`NostrClientTransport` resolves operational relays in this order:

1. explicit operational relays from `relayHandler`
2. relay hints embedded in `nprofile`
3. CEP-17 relay-list discovery via `discoveryRelayUrls`
4. SDK bootstrap discovery relays when `discoveryRelayUrls` is omitted

This allows leaner client setup when the target server already publishes `kind:10002` metadata.

Use `relayHandler` when you already know the relays you want to operate against or when you want tighter control over relay behavior. Omit it when you want the SDK to resolve relays dynamically from server hints and relay-list metadata.

## Stateless Mode

Skip the initialization handshake for faster connections:

```typescript
const transport = new NostrClientTransport({
  signer,
  serverPubkey: SERVER_PUBKEY,
  isStateless: true, // Skip initialize roundtrip
});
```

## Transport Key Authorization (CEP-75)

When a server requires authorization (`-32044 Authorization Required`) or accepts user identity (`support_authorization` tag), give `NostrClientTransport` an `authorization` option with the **user's identity signer**. The transport's own `signer` stays the transport key.

Requires a `@contextvm/sdk` release with CEP-75 support (including `typ: 'cep-75'`).

```typescript
import {
  NostrClientTransport,
  PrivateKeySigner,
  EncryptionMode,
  type NostrSigner,
} from '@contextvm/sdk';

const transport = new NostrClientTransport({
  signer: new PrivateKeySigner(transportPrivateKeyHex), // transport key (per session/identity)
  serverPubkey: SERVER_PUBKEY,
  encryptionMode: EncryptionMode.REQUIRED, // recommended; plaintext requires allowPlaintext
  authorization: {
    signer: window.nostr as unknown as NostrSigner, // user's identity signer (NIP-07 / NIP-46)
    // lifetimeSeconds: 3600, // default 3600; capped by server max_lifetime
    // proactive: true, // present before first request instead of waiting for -32044
  },
});

await client.connect(transport);

// Optional explicit user action ("Sign in" button) or retry after decline:
const accepted = await transport.authorize();
```

Public methods on `NostrClientTransport`:

- `await transport.authorize(): Promise<boolean>` — resets refusal/cooldown state and authorizes (or joins an in-flight round) now.
- `transport.hasAuthorization(): boolean` — client-side view of whether a binding is active and unexpired (server eviction can still require re-authorization).
- `transport.getServerAuthorizationSupport(): 'required' | 'optional' | undefined` — server's advertised mode, learned from discovery tags or a first `-32044`.

Client behavior to design around:

- **Automatic flow:** on `-32044`, concurrent rejections share one signer prompt, present on an internal `ping`, and retry each waiting request once without the tag. Any response other than `-32044` on `ping` confirms the binding.
- **Decline vs transient errors:** user refusal (matched by default regex or `isDeclineError`) stops all further prompts until `authorize()` is called. Failing requests reject with `McpError` code `-32044` — don't auto-retry in a loop. Transient signer failures pause prompts for 30s.
- **Custom signers:** override `isDeclineError: (err) => ...` if the signer returns non-English or structured refusal codes. `identityPubkey` can pin the expected signer pubkey (defaults to `signer.getPublicKey()`).
- **One identity per transport key:** a transport key acts for at most one identity on a server. Switching user accounts requires a fresh `NostrClientTransport` with a fresh transport `signer`. Don't share one transport key across multiple users.
- **Plaintext warning:** with `encryptionMode: EncryptionMode.DISABLED`, the transport refuses to send the tag unless `allowPlaintext: true`, which publicly reveals the identity↔transport link on relays. Only use with explicit user consent.
- **Payments wrapper caveat:** `withClientPayments(transport)` returns a wrapper object that does not expose `.authorize()` or `.hasAuthorization()`. Automatic `-32044` retries still work internally, but call `authorize()` on the underlying `transport` reference.

## Proxy Pattern

Use `NostrMCPProxy` to connect existing MCP clients to ContextVM servers:

```typescript
import { NostrMCPProxy } from '@contextvm/sdk';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const proxy = new NostrMCPProxy({
  // Local transport for existing client to connect to
  mcpHostTransport: new StdioServerTransport(),

  // Remote server connection
  nostrTransportOptions: {
    signer,
    serverPubkey: SERVER_PUBKEY,
  },
});

await proxy.start();
```

This allows any standard MCP client to use ContextVM servers without native support.

## Encryption

Control encryption behavior:

```typescript
// Require encrypted connections only
encryptionMode: EncryptionMode.REQUIRED;

// Use encryption if server supports it (default)
encryptionMode: EncryptionMode.OPTIONAL;

// Never use encryption
encryptionMode: EncryptionMode.DISABLED;
```

## Client Templates

See [`assets/client-template.ts`](assets/client-template.ts) for a complete boilerplate.

## Tooling: ctxcn (generate a typed TypeScript client)

If you are building a TypeScript app and want remote ContextVM tools to feel like local functions, use `ctxcn`.

High-level behavior:

- Connects to a ContextVM server.
- Reads `tools/list` schemas.
- Generates TypeScript client code into your repo (shadcn-style: you own the generated code).

From ContextVM docs/blog references, the basic flow is:

```bash
npx @contextvm/ctxcn init
npx @contextvm/ctxcn add <server-pubkey>
npx @contextvm/ctxcn update
```

Use this when:

- You want end-to-end type safety.
- You want IDE autocomplete for server tools.
- You want to avoid hand-writing tool interfaces.

## Reference Materials

- [`references/nostr-way-without-sdks.md`](references/nostr-way-without-sdks.md) - The Nostr primitives behind CVM (raw events, JSON-RPC, manual implementation)
- [`references/discovery.md`](references/discovery.md) - Server discovery patterns
- [`references/proxy-pattern.md`](references/proxy-pattern.md) - Using NostrMCPProxy
- [`references/stateless-mode.md`](references/stateless-mode.md) - Stateless connection details
