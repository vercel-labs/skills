# NostrServerTransport Configuration

## Complete Options Interface

```typescript
interface NostrServerTransportOptions {
  // Required
  signer: NostrSigner;
  relayHandler: RelayHandler | string[];

  // Optional - Server metadata
  serverInfo?: ServerInfo;
  profileMetadata?: ProfileMetadata;

  // Optional - Discovery
  /** @deprecated Use isAnnouncedServer instead. */
  isPublicServer?: boolean;
  isAnnouncedServer?: boolean;
  publishRelayList?: boolean;
  relayListUrls?: string[];
  bootstrapRelayUrls?: string[];

  // Optional - Access control
  allowedPublicKeys?: string[];
  isPubkeyAllowed?: (clientPubkey: string) => boolean | Promise<boolean>;
  excludedCapabilities?: CapabilityExclusion[];
  isCapabilityExcluded?: (exclusion: CapabilityExclusion) => boolean | Promise<boolean>;
  authorization?: TransportAuthorizationOptions;

  // Optional - Features
  injectClientPubkey?: boolean;
  injectRequestEventId?: boolean;
  encryptionMode?: EncryptionMode;
  logLevel?: LogLevel;
}
```

## ServerInfo

```typescript
interface ServerInfo {
  name?: string; // Human-readable name
  picture?: string; // Icon URL
  website?: string; // Website URL
  about?: string; // Description
}
```

## ProfileMetadata

```typescript
interface ProfileMetadata {
  name?: string;
  about?: string;
  picture?: string;
  banner?: string;
  website?: string;
  nip05?: string;
  lud16?: string;
  [key: string]: unknown;
}
```

The `profileMetadata` object is serialized as JSON and published as a NIP-01 `kind:0` event. Publication is **opt-in** and only happens when `profileMetadata` is provided.

Key behaviors:

- `kind:0` publication is independent from `isAnnouncedServer`
- A server can publish profile metadata even when it does **not** publish public announcement events
- The profile event is sent through the same discoverability publication path as relay-list and announcement events
- `bootstrapRelayUrls` also help distribute profile metadata in local or non-WebSocket relay environments

## CapabilityExclusion

```typescript
interface CapabilityExclusion {
  method: string; // e.g., "tools/call", "tools/list"
  name?: string; // Specific tool/resource name
}
```

## Dynamic Authorization Callbacks

### isPubkeyAllowed

```typescript
isPubkeyAllowed?: (clientPubkey: string) => boolean | Promise<boolean>;
```

Dynamic authorization callback that receives a client public key and returns `true` to allow the connection. Can be async.

When used with `allowedPublicKeys`, both checks must pass (AND logic):

- Client must be in `allowedPublicKeys` (if configured)
- `isPubkeyAllowed` must return `true` (if configured)

Example:

```typescript
isPubkeyAllowed: async (clientPubkey) => {
  const subscription = await db.subscriptions.findByPubkey(clientPubkey);
  return subscription?.isActive ?? false;
};
```

### isCapabilityExcluded

```typescript
isCapabilityExcluded?: (exclusion: CapabilityExclusion) => boolean | Promise<boolean>;
```

Dynamic capability exclusion callback that receives a capability pattern and returns `true` to bypass pubkey authorization. Can be async.

Evaluated after static `excludedCapabilities`. Receives the exclusion being checked as a `CapabilityExclusion` object.

Example:

```typescript
isCapabilityExcluded: async (exclusion) => {
  // Check feature flags for temporarily public capabilities
  if (exclusion.method === 'tools/call') {
    return await featureFlags.isToolPublic(exclusion.name);
  }
  return false;
};
```

## TransportAuthorizationOptions (CEP-75)

```typescript
interface TransportAuthorizationOptions {
  mode: 'required' | 'optional';
  maxLifetimeSeconds?: number; // default 86400 (24h)
  maxBindings?: number; // default 10000 (LRU cap)
  requiresAuthorization?: (message: JSONRPCMessage) => boolean; // default: every request
  isDirectIdentity?: (pubkey: string) => boolean | Promise<boolean>; // default: allowedPublicKeys / isPubkeyAllowed
  rejectionReplyLimit?: {
    perKeyPerMinute?: number; // default 10
    totalPerMinute?: number; // default 600
  };
}
```

Transport API methods added when CEP-75 is configured (methods are safe no-ops/false without it):

- `endAuthorizationBinding(transportPubkey: string): boolean`
- `endAuthorizationForIdentity(identityPubkey: string): string[]`
- `getAuthorizedIdentity(transportPubkey: string): string | undefined`

Additional context fields:

- `ServerMessageContext` (`onmessageWithContext`): `{ clientPubkey: string; authPubkey?: string }`.
- `inboundMiddleware` `ctx`: includes `authPubkey?: string` alongside `clientPubkey`.

Interaction notes:

- `params._meta.authPubkey` is injected for authorized requests and processed notifications without needing `injectClientPubkey: true`. `injectClientPubkey` only controls `params._meta.clientPubkey`.
- `rejectionReplyLimit` silently drops `-32044` replies once the budget is exhausted; requests are still rejected (not forwarded).
- Bindings are in-memory and LRU-bounded by `maxBindings`; restart or eviction makes keys unbound until clients react to `-32044`.

## EncryptionMode

- `OPTIONAL` (default) - Use encryption if client supports it
- `REQUIRED` - Only accept encrypted connections
- `DISABLED` - Never use encryption

## Discoverability Options

- `isAnnouncedServer` - Publishes public announcement metadata for relay-based discovery
- `isPublicServer` - Deprecated alias for `isAnnouncedServer`
- `publishRelayList` - TypeScript SDK option that publishes `kind:10002` relay-list metadata unless explicitly disabled
- `relayListUrls` - Explicit relay URLs to advertise in the relay list
- `bootstrapRelayUrls` - Extra relays where discoverability events are published without advertising them as operational relays
- `profileMetadata` - Optional NIP-01 `kind:0` social profile metadata (CEP-23). Independent from `isAnnouncedServer`

## CEP-15 Common Tool Schemas

CEP-15 common tool schema publication is configured by decorating `NostrServerTransport` with `withCommonToolSchemas()`.

```typescript
const transport = withCommonToolSchemas(
  new NostrServerTransport({
    signer,
    relayHandler: relayPool,
    isAnnouncedServer: true,
  }),
  {
    tools: [{ name: 'translate_text' }],
    categories: ['translation', 'language-tools'],
  }
);
```

Behavior:

- computes a schema hash from the tool `name`, normalized `inputSchema`, and optional `outputSchema`
- injects `_meta['io.contextvm/common-schema'].schemaHash` into `tools/list`
- adds matching `i` and `k` tags to announced tools lists
- adds optional `t` category tags to announced tools lists when `categories` are configured

Constraints:

- use this only for tools that intentionally match a shared public contract
- tool `name` is part of the schema identity
- `outputSchema` affects the hash when present
- `categories` are best-effort announcement tags and do not affect schema identity
- remote `$ref` values must be resolved before hashing

## LogLevel

- `debug` - Detailed tracing
- `info` - Lifecycle events
- `warn` - Unexpected situations
- `error` - Failures
- `silent` - No logging

## Structured Tool Results

When building MCP servers on top of [`NostrServerTransport`](../../references/transport-config.md), structured outputs are defined at the tool level rather than on the transport.

- Use `outputSchema` on [`server.registerTool()`](../../SKILL.md) when the tool should expose a validated machine-readable result.
- Return `structuredContent` for programmatic consumers.
- Return `content` for human-readable summaries only.
- `content` and `structuredContent` do not need to contain the same data.
- If a tool is intended only for machine consumption, `content` may be `[]`.

Minimal pattern:

```typescript
server.registerTool(
  'get_weather',
  {
    description: 'Get weather information for a city',
    inputSchema: z.object({ city: z.string(), country: z.string() }),
    outputSchema: z.object({
      temperature: z.object({ celsius: z.number(), fahrenheit: z.number() }),
      conditions: z.string(),
    }),
  },
  async () => ({
    content: [],
    structuredContent: {
      temperature: { celsius: 22, fahrenheit: 71.6 },
      conditions: 'sunny',
    },
  })
);
```
