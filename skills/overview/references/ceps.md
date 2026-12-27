# ContextVM Enhancement Proposals (CEPs)

## CEP-4: Encryption Support

**Status**: Final

### Summary

Optional end-to-end encryption using simplified NIP-17/NIP-59 pattern.

### Key Points

- Servers advertise encryption support via `support_encryption` tag
- Messages encrypted using NIP-44
- Gift wrap (kind 1059) conceals metadata
- Recipient public key still visible in `p` tag (limitation of NIP-59)

### Discovery

Clients detect encryption support:

1. Check for `support_encryption` tag in server announcements
2. Attempt encrypted handshake during initialization

---

## CEP-6: Public Server Announcements

**Status**: Final

### Summary

Server discovery mechanism using replaceable events.

### Event Kinds

| Kind  | Content                 |
| ----- | ----------------------- |
| 11316 | Server announcement     |
| 11317 | Tools list              |
| 11318 | Resources list          |
| 11319 | Resource templates list |
| 11320 | Prompts list            |

### Server Announcement Example

```json
{
  "kind": 11316,
  "content": {
    "protocolVersion": "2025-07-02",
    "capabilities": {...},
    "serverInfo": {
      "name": "ExampleServer",
      "version": "1.0.0"
    }
  },
  "tags": [
    ["name", "Example Server"],
    ["about", "Server description"],
    ["support_encryption"]
  ]
}
```

---

## CEP-17: Server Relay List Metadata

**Status**: Draft

### Summary

Servers can publish `kind:10002` relay-list metadata so clients can discover where the server is reachable.

### Key Points

- Uses NIP-65-style `r` tags
- Unmarked `r` tags are the recommended ContextVM profile
- Bootstrap relays can be used for discoverability publication without being advertised as operational relays
- Complements CEP-6 by separating what a server offers from where it is reachable

---

## CEP-19: Ephemeral Gift Wraps

**Status**: Draft

### Summary

Optional ephemeral encrypted wrapper using gift-wrap kind `21059`.

### Key Points

- Extends CEP-4 encryption behavior
- `support_encryption_ephemeral` advertises support
- If both peers support it, implementations should prefer `21059`
- Fallback to persistent gift wraps `1059` preserves interoperability

---

## CEP-22: Oversized Payload Transfer

**Status**: Draft

### Summary

Bounded oversized payload transfer for ContextVM using MCP `notifications/progress` framing.

### Key Points

- Allows requests and responses larger than practical relay event limits to be transferred safely
- Uses the MCP `progressToken` as the transfer identifier
- Supports `start`, `accept`, `chunk`, `end`, and `abort` frames
- Uses SHA-256 digest validation over the exact serialized JSON-RPC message
- Supports bounded out-of-order reassembly with local receiver policy limits
- Is enabled by default in the TypeScript SDK transports, with an explicit `oversizedTransfer.enabled` switch

### Practical SDK Semantics

- Most SDK consumers do not handle chunking directly; transports do it automatically
- Client-to-server stateless bootstrap may require an `accept` handshake before chunks are sent
- Useful tuning points are whether the feature is enabled, the proactive threshold, chunk size, and receiver policy bounds

---

## CEP-23: Server Profile Metadata and Social Communications

**Status**: Draft

### Summary

Optional social presence primitives for ContextVM servers using standard Nostr events: `kind:0` profile metadata and `kind:1` notes for social communications.

### Key Points

- Servers MAY publish `kind:0` metadata signed by the same server keypair used for protocol operation and announcements
- Servers MAY also publish regular `kind:1` notes for social announcements, public updates, changelogs, and operator communication
- Profile metadata publication is explicitly **opt-in** via the `profileMetadata` transport option
- `kind:0` publication is independent from `isAnnouncedServer` — a server can publish profile metadata even when it does not publish public announcement events
- `serverInfo` powers ContextVM discovery and initialize semantics; `profileMetadata` powers Nostr social/profile identity
- Common `kind:0` fields: `name`, `about`, `picture`, `banner`, `website`, `nip05`, `lud16`

### SDK Configuration

```typescript
const transport = new NostrServerTransport({
  signer,
  relayHandler: relayPool,
  isAnnouncedServer: true,
  profileMetadata: {
    name: 'My Awesome MCP Server',
    about: 'Public MCP provider on Nostr',
    picture: 'https://example.com/avatar.png',
    website: 'https://example.com',
    nip05: 'server@example.com',
  },
  serverInfo: {
    name: 'My Awesome MCP Server',
    website: 'https://example.com',
  },
});
```

---

## CEP-16: Client Public Key Injection

**Status**: Final

### Summary

Optional injection of client public key into request metadata.

### Configuration

```typescript
const transport = new NostrServerTransport({
  signer: new PrivateKeySigner(serverPrivateKey),
  relayHandler: new ApplesauceRelayPool([relayUrl]),
  injectClientPubkey: true, // Enable injection
});
```

### Injected Metadata

When enabled, requests include `_meta.clientPubkey`:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "...": "...",
    "_meta": {
      "clientPubkey": "<client-public-key-hex>",
      "requestEventId": "<nostr-event-id-hex>"
    }
  }
}
```

### Use Cases

- Authentication and authorization
- Per-client rate limiting
- Usage tracking
- Personalization

## CEP-75: Transport Key Authorization

**Status**: Draft

### Summary

Lets a user's identity key authorize a session's transport key (kind `27519` NWT profile) so the transport key can act for that user on one server until `exp` without the identity key signing traffic. Binds identity to transport key via `cnf` and `typ: 'cep-75'`.

### Error code

`-32044` with message `Authorization Required` and `data.reason` (`missing` or `invalid`), optional `data.max_lifetime`.

### Server and client options

```typescript
// Server
authorization: { mode: 'required' | 'optional', maxLifetimeSeconds?: number }

// Client (separate from transport's own signer)
authorization: { signer: userIdentitySigner, lifetimeSeconds?: 3600, proactive?: false }
```

Server injects `params._meta.authPubkey` (user identity) and strips client-supplied `authPubkey` on every inbound message. `params._meta.clientPubkey` remains the transport key. Transport-level access checks (`allowedPublicKeys`, `isPubkeyAllowed`) evaluate the effective identity, and CEP-75 runs before CEP-8 payment pricing/invoices.

### Discovery tags

`support_authorization` (`required` or `optional`) and `authorization_max_lifetime` (seconds, default 86400) appear on announcements and first direct messages; `-32044` rejections also carry `name` and these tags.
