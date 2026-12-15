# Raemote Push Relay Architecture

## 1. Scope

This repository contains the **push data plane** only. It is public,
self-hostable, and replaceable. Raemote's commercial control plane — the
entitlement service that verifies App Store purchases and decides plans — is
private and deliberately not part of this repository.

The split is intentional:

- self-hosters and hosted users interact with the same push relay;
- the relay can be audited and operated without exposing Raemote's commercial
  logic;
- Apple purchase verification, account recovery, subscriptions, and abuse
  decisions stay in a small private control plane;
- the relay remains useful with static operator-issued server tokens when no
  entitlement service exists.

## 2. Planes

```
                         hosted Raemote
                    +---------------------+
 iOS / raemoted --->|  entitlement        |  private control plane
                    |  Apple IAP, account |
                    |  plan, credentials  |
                    +----------+----------+
                               | operator admin API
                    +----------v----------+
                    |  raemote push relay |  public data plane
                    |  APNs, quota        |
                    +---------------------+
```

The entitlement service never sends notification content to the relay. It
sends only a plan snapshot and a request to mint/revoke a server-scoped
credential.

## 3. Trust boundaries

| Component | Trusted for | Not trusted for | Secrets |
| --- | --- | --- | --- |
| Apple | Payment, renewal, refund, revocation | Raemote account identity | Apple signing keys |
| Entitlement service (private) | Account, plan, limits, server-credential issuance | Notification content, APNs delivery | Account database, Apple IAP credentials, relay admin token |
| Push relay (this repo) | APNs delivery, quota enforcement, signed-push verification | Verifying Apple receipts or self-claimed plans | APNs `.p8`, relay master key |
| `raemoted` | Composing and signing content | Declaring itself Pro | Server token, notification keys |
| iOS app | Starting a purchase, showing entitlement UI | Granting itself Pro | Account master key, endpoint key |

The relay accepts a plan snapshot only from its operator. In the hosted
service that operator is the private entitlement service, authenticated with a
long-lived admin bearer token. A self-hoster can use the same admin API, or the
local admin CLI.

## 4. Push request authentication

Every data-plane request from `raemoted` carries:

- `Authorization: Bearer <server_token>`;
- `X-Raemote-Node: <64-hex iroh node id>`;
- `X-Raemote-Timestamp: <unix seconds>`;
- `X-Raemote-Nonce: <16 random bytes, base64url>`;
- `X-Raemote-Signature: <Ed25519 signature, base64url>`.

The signature covers the method, path, timestamp, nonce, and exact body. The
relay resolves the token to one account + server, checks the node binding,
rejects replayed nonces, verifies the signature, and only then touches quota or
APNs.

The server token is scoped to one account and one iroh node. It cannot manage
the account, start a purchase, or mint another server token.

## 5. Notification confidentiality

`raemoted` encrypts the title, content, and tap target with a per-device
AES-256-GCM key established during pairing. The relay receives:

- a message id, device id, key id, nonce, ciphertext, expiry, and priority;
- no plaintext, no app name, no SSH username.

The relay forwards the ciphertext in the APNs payload. The iOS Notification
Service Extension, which shares the per-device key through the app group,
decrypts it on the phone. The relay is therefore not part of the plaintext
trust boundary.

## 6. Accounts, plans, and credentials

The relay stores only snapshots:

- `accounts(id, plan, status, valid_until, suspended)`;
- `servers(server_id, account_id, node, token_hash, revoked)`;
- `devices(device_id, account_id, encrypted APNs token, topic, environment)`;
- bindings, usage, nonces, and idempotency records.

The private entitlement service owns the real account and App Store
transaction state. It calls:

- `PUT /v1/admin/accounts/{id}` to create or replace the plan snapshot;
- `POST /v1/admin/accounts/{id}/servers/{node}/credential` to mint/rotate a
  server credential;
- `DELETE /v1/admin/accounts/{id}/servers/{node}` to revoke one credential;
- `DELETE /v1/admin/accounts/{id}` to remove all relay state.

These admin routes are disabled unless an admin token is configured. The relay
never accepts self-claimed plans from a client.

## 7. Hosted and self-hosted operation

| User | iroh relay | push relay | entitlement |
| --- | --- | --- | --- |
| hosted free | N0 public relay | free tier | yes, free limits |
| hosted pro | Raemote Pro (future relay) | pro tier | yes, paid limits |
| self-hosted | user's relay | user's relay | no |

In self-hosted mode the operator:

1. runs the relay with their own APNs key and database;
2. creates an account with `admin create-account`;
3. enrolls each server node with `admin enroll-server`;
4. installs the one-time server token into `raemoted`.

The hosted entitlement service is not required and cannot reach a self-hosted
relay.

## 8. Failure and revocation behavior

- A refund or expiry updates the entitlement service first, then the relay
  snapshot. New pushes use the relay's snapshot and fail closed if it says the
  plan is free or suspended.
- The relay enforces quota on every push; a stale cached plan is never enough
  to authorize a push.
- Account deletion and credential revocation are idempotent, so the control
  plane can retry safely.
- The self-hosted Rust relay's per-device rate limiter is in memory and assumes
  one instance. The Cloudflare Worker uses D1 for rate limits, nonces,
  idempotency, and quota, so it can run on Cloudflare's shared edge.
