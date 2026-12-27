# Security Patterns for ContextVM Servers

## Pattern 1: Fully Private Server (Default)

Only specific clients can connect:

```typescript
new NostrServerTransport({
  signer,
  relayHandler: relayPool,
  allowedPublicKeys: [client1, client2, client3],
  isAnnouncedServer: false, // No announcements. This is the default
});
```

## Pattern 2: Public Discovery, Private Access

Anyone can discover the server, only authorized clients can use it:

```typescript
new NostrServerTransport({
  signer,
  relayHandler: relayPool,
  isAnnouncedServer: true, // Announce to network
  allowedPublicKeys: [client1, client2],
  excludedCapabilities: [
    { method: 'tools/list' }, // Public: anyone can see tools
  ],
});
```

## Pattern 3: Tiered Access

Different access levels based on client identity:

```typescript
new NostrServerTransport({
  signer,
  relayHandler: relayPool,
  injectClientPubkey: true, // Access clientPubkey in tools (authPubkey needs no flag)
});

// In tool handler:
async (args, extra) => {
  // Prefer authPubkey: with CEP-75, clientPubkey is a session transport key that can rotate.
  const userKey = (extra._meta?.authPubkey ?? extra._meta?.clientPubkey) as string;
  const tier = await getClientTier(userKey);

  if (tier === 'premium') {
    return premiumResult;
  } else if (tier === 'basic') {
    return basicResult;
  } else {
    throw new Error('Unauthorized');
  }
};
```

## Pattern 4: Rate Limiting

Track and limit usage per user identity (not per transport key, so CEP-75 clients cannot evade limits by rotating keys):

```typescript
const transport = new NostrServerTransport({
  signer,
  relayHandler: relayPool,
  injectClientPubkey: true, // also injects clientPubkey fallback
});

const usageStore = new Map<string, number>();

async (args, extra) => {
  const subjectKey = (extra._meta?.authPubkey ?? extra._meta?.clientPubkey) as string;
  const current = usageStore.get(subjectKey) || 0;

  if (current > 100) {
    throw new Error('Rate limit exceeded');
  }

  usageStore.set(subjectKey, current + 1);
  return result;
};
```

## Pattern 5: Dynamic Authorization with External Checks

Use runtime authorization with external services or databases:

```typescript
new NostrServerTransport({
  signer,
  relayHandler: relayPool,
  // Optional static allowlist for known trusted clients
  allowedPublicKeys: ['admin-pubkey', 'service-account'],
  // Dynamic check - both must pass when both are configured
  isPubkeyAllowed: async (clientPubkey) => {
    // Check subscription status in your database
    const subscription = await db.subscriptions.findByPubkey(clientPubkey);
    return subscription?.isActive && !subscription.isExpired;
  },
});
```

## Pattern 6: Feature Flag Based Access

Dynamically control which capabilities are public using feature flags:

```typescript
new NostrServerTransport({
  signer,
  relayHandler: relayPool,
  allowedPublicKeys: ['trusted-client'],
  // Static exclusions for always-public capabilities
  excludedCapabilities: [{ method: 'tools/list' }, { method: 'tools/call', name: 'get_status' }],
  // Dynamic exclusions for feature-flagged capabilities
  isCapabilityExcluded: async (exclusion) => {
    if (exclusion.method === 'tools/call' && exclusion.name) {
      // Check if this specific tool is temporarily public
      return await featureFlags.isToolPublic(exclusion.name);
    }
    return false;
  },
});
```

## Pattern 7: Delegated User Identity (CEP-75)

Let users authorize session transport keys with their identity signer instead of exposing identity private keys to every transport:

```typescript
new NostrServerTransport({
  signer,
  relayHandler: relayPool,
  allowedPublicKeys: ['allowed-user-identity-pubkey'], // user identities, not transport keys
  authorization: {
    mode: 'required', // or 'optional' to enrich authenticated users only
    maxLifetimeSeconds: 3600, // shorter lifetimes reduce stolen-transport-key exposure
  },
});
```

Security rules for this pattern:

- **Only trust `_meta.authPubkey` through a CEP-75 transport.** CEP-75 servers strip client-supplied `authPubkey` even when `authorization` is unset, but a non-CEP-75 gateway or older transport version will pass through whatever a client put in `params._meta`. If such a path exists, ignore `authPubkey` on it.
- **Do not trust `params._meta.authPubkey` supplied by tool arguments.** Read `extra._meta` (transport-injected metadata), never user-controlled tool `args`.
- **One identity per transport key.** If a server explicitly ends a binding (`endAuthorizationBinding` / `endAuthorizationForIdentity`), the ended authorization event cannot be replayed until expiry; clients must obtain a freshly signed grant. Capacity eviction (`maxBindings`) acts like a restart and does not record ended-event IDs; on `-32044` clients obtain a freshly signed grant rather than resending the old event.
