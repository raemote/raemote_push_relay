# Raemote Push Relay Architecture

## Scope

This repository is the push data plane: signed push intake, device bindings,
quota enforcement, and APNs delivery. It can run self-hosted or on Cloudflare
Workers with D1. Account and plan decisions come from the operator through the
admin CLI or HTTP API; notification plaintext never returns to the relay.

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

The relay stores snapshots and routing state:

- `accounts(id, plan, status, valid_until, suspended)`
- `servers(server_id, account_id, node, token_hash, revoked)`
- `devices(device_id, account_id, encrypted APNs token, topic, environment)`
- bindings, usage, nonces, and idempotency records

Plan limits live in `worker/src/plan-policy.json` and are exposed through
`GET /v1/admin/plans`.

## Admin API

Disabled unless an admin token is configured. Operators use it to:

- `PUT /v1/admin/accounts/{id}` — create or replace a plan snapshot;
- `POST /v1/admin/accounts/{id}/servers/{node}/credential` — mint or rotate a
  server credential;
- `DELETE /v1/admin/accounts/{id}/servers/{node}` — revoke one credential;
- `DELETE /v1/admin/accounts/{id}` — delete relay state.

## Deployment

| Deployment | Storage | Rate limits | Notes |
| --- | --- | --- | --- |
| Self-hosted Rust | SQLite | in memory | single relay instance |
| Cloudflare Worker | D1 | D1-backed | shared edge; daily cleanup cron |

Self-hosted setup:

1. Run the relay with an APNs key and database.
2. Create an account with `admin create-account`.
3. Enroll each server node with `admin enroll-server`.
4. Put the one-time server token into `raemoted`.

## Failure behavior

- Quota is checked on every push; the relay enforces its current plan snapshot.
- Account deletion and credential revocation are idempotent, so operator retries
  are safe.
- Expired nonces, stale idempotency records, old rate-limit buckets, and quota
  history older than 35 days are cleaned up by the Worker cron.
