# SDK Interfaces Reference

## NostrSigner

```typescript
interface NostrSigner {
  /** Returns the public key in hex format */
  getPublicKey(): Promise<string>;

  /** Signs a Nostr event */
  signEvent(event: EventTemplate): Promise<NostrEvent>;

  /** Optional NIP-44 encryption support */
  nip44?: {
    encrypt(pubkey: string, plaintext: string): Promise<string>;
    decrypt(pubkey: string, ciphertext: string): Promise<string>;
  };
}
```

## RelayHandler

```typescript
interface RelayHandler {
  /** Connect to all configured relays */
  connect(): Promise<void>;

  /** Disconnect from specified or all relays */
  disconnect(relayUrls?: string[]): Promise<void>;

  /** Publish event to all connected relays */
  publish(event: NostrEvent): Promise<void>;

  /**
   * Subscribe to events matching filters.
   * Must be non-blocking - return immediately.
   */
  subscribe(
    filters: Filter[],
    onEvent: (event: NostrEvent) => void,
    onEose?: () => void
  ): Promise<void>;

  /** Unsubscribe from all active subscriptions */
  unsubscribe(): void;
  getRelayUrls(): string[];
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

Published as a NIP-01 `kind:0` event. See CEP-23. Optional and independent from `isAnnouncedServer`.

## BaseNostrTransportOptions

```typescript
interface BaseNostrTransportOptions {
  signer: NostrSigner;
  relayHandler: RelayHandler | string[];
  encryptionMode?: EncryptionMode;
  logLevel?: LogLevel;
}
```

## NostrTransportOptions (Client)

```typescript
interface NostrTransportOptions extends BaseNostrTransportOptions {
  serverPubkey: string;
  isStateless?: boolean;
  authorization?: ClientAuthorizationOptions;
}
```

## NostrServerTransportOptions

```typescript
interface NostrServerTransportOptions extends BaseNostrTransportOptions {
  serverInfo?: ServerInfo;
  profileMetadata?: ProfileMetadata;
  /** @deprecated Use isAnnouncedServer instead. */
  isPublicServer?: boolean;
  isAnnouncedServer?: boolean;
  publishRelayList?: boolean;
  relayListUrls?: string[];
  bootstrapRelayUrls?: string[];
  allowedPublicKeys?: string[];
  excludedCapabilities?: CapabilityExclusion[];
  injectClientPubkey?: boolean;
  injectRequestEventId?: boolean;
  authorization?: TransportAuthorizationOptions;
}
```

## ClientAuthorizationOptions (CEP-75)

```typescript
interface ClientAuthorizationOptions {
  signer: NostrSigner; // user identity signer
  identityPubkey?: string;
  lifetimeSeconds?: number; // default 3600
  proactive?: boolean; // default false
  describe?: (ctx: AuthorizationDescriptionContext) => string;
  isDeclineError?: (error: unknown) => boolean;
  allowPlaintext?: boolean; // default false
}
```

## TransportAuthorizationOptions (CEP-75)

```typescript
interface TransportAuthorizationOptions {
  mode: 'required' | 'optional';
  maxLifetimeSeconds?: number; // default 86400
  maxBindings?: number; // default 10000
  requiresAuthorization?: (message: JSONRPCMessage) => boolean;
  isDirectIdentity?: (pubkey: string) => boolean | Promise<boolean>;
  rejectionReplyLimit?: { perKeyPerMinute?: number; totalPerMinute?: number };
}
```

## ServerMessageContext

```typescript
interface ServerMessageContext {
  clientPubkey: string; // transport key
  authPubkey?: string; // bound/direct user identity when authorized
}
```

## CapabilityExclusion

```typescript
interface CapabilityExclusion {
  method: string; // e.g., "tools/call"
  name?: string; // e.g., "specific_tool"
}
```
