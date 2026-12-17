# Raemote Push Relay Architecture

## Scope

This repository is the push data plane: signed push intake, device bindings,
quota enforcement, and APNs delivery. It runs as a Cloudflare Worker with D1;
self-hosting means deploying the same Worker to your own Cloudflare account.
Account and plan decisions come from the operator through the admin HTTP API;
notification plaintext never returns to the relay.

```
iOS / raemoted ──signed encrypted request──▶ push relay ──ciphertext──▶ APNs
                                                    ▲
                                      operator ─────┘ admin API (accounts,
                                                     plans, credentials)
```

## Request authentication

Every data-plane request from `raemoted` carries:

- `Authorization: Bearer <server_token>`
- `X-Raemote-Node: <64-hex iroh node id>`
- `X-Raemote-Timestamp: <unix seconds>`
- `X-Raemote-Nonce: <16 random bytes, base64url>`
- `X-Raemote-Signature: <Ed25519 signature, base64url>`

The signature covers the method, path, timestamp, nonce, and exact body. The
relay resolves the token to one account and server, checks the node binding,
rejects replayed nonces, verifies the signature, then applies quota and APNs
delivery. A server token is scoped to one account and one iroh node.

## Notification confidentiality

`raemoted` encrypts title, body, and tap target with the per-device
AES-256-GCM key established during pairing. The relay receives a message id,
device id, key id, nonce, ciphertext, expiry, and priority. The iOS Notification
Service Extension decrypts the payload on the phone.

## Storage

D1 migrations under `worker/migrations/` are the single schema source. The
relay stores plan snapshots and routing state:

- `accounts(id, plan, status, valid_until, suspended)`
- `servers(server_id, account_id, node, token_hash, revoked)`
- `devices(device_id, account_id, encrypted APNs token, topic, environment)`
- bindings, usage, nonces, idempotency, and rate-limit state

Plan limits live in `worker/src/plan-policy.json` (`free`: 50 pushes/day, 2
devices, 1 server; `pro`: 5000 pushes/day, 10 devices, 10 servers) and are
exposed through `GET /v1/admin/plans`. The entitlement service reads that route
as its canonical policy source.

## Admin API

Disabled unless an admin token is configured. Operators use it to:

- `GET /v1/admin/plans` — read the canonical plan policy;
- `PUT /v1/admin/accounts/{id}` — create or replace a plan snapshot;
- `POST /v1/admin/accounts/{id}/servers/{node}/credential` — mint or rotate a
  server credential;
- `DELETE /v1/admin/accounts/{id}/servers/{node}` — revoke one credential;
- `DELETE /v1/admin/accounts/{id}` — delete relay state.

All admin routes require `Authorization: Bearer $RELAY_ADMIN_TOKEN` (disabled
when the token is unset or shorter than 16 non-whitespace characters).

## Deployment

Deploy the Worker with D1:

1. Create the D1 database and apply `worker/migrations/`.
2. Configure `APNS_TOPIC` and `APNS_ENVIRONMENT`, then set the APNs key,
   relay master key, and admin token as Worker secrets.
3. Deploy with `wrangler deploy`. `wrangler.jsonc` is production
   (`APNS_ENVIRONMENT=production`, `raemote-push.pulsealkaid.com`);
   `wrangler.sandbox.jsonc` is the sandbox Worker
   (`APNS_ENVIRONMENT=both`, `raemote-push-sandbox.pulsealkaid.com`, separate
   D1) so it can serve Debug development tokens and optional sandbox-pair
   Release validation tokens; Release/TestFlight builds use the production
   Worker. A relay configured for a single environment rejects tokens for the
   other one; delivery always uses the device's registered environment.
4. Create an account with `PUT /v1/admin/accounts/{id}`.
5. Enroll each server node with the credential endpoint.
6. Put the one-time server token into `raemoted` (the official iOS app does
   this over iroh when notifications are toggled on).

Quotas and per-device rate limits are stored in D1, so multiple Worker
isolates share the same state.

## Failure behavior

- Quota is checked on every push; the relay enforces its current plan snapshot.
- Account deletion and credential revocation are idempotent, so operator retries
  are safe.
- Expired nonces, stale idempotency records, old rate-limit buckets, and quota
  history older than 35 days are cleaned up by the Worker cron.
