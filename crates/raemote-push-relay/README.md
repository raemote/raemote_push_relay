# Raemote Push Relay

This crate is the public, self-hostable APNs data plane for Raemote. It is a
clean-room Rust implementation; no Bark code is copied.

It deliberately never sees notification plaintext. A paired server encrypts
the title, content, and tap target with a per-device AES-256-GCM key before
signing the request. The relay only receives ciphertext metadata, stores APNs
tokens encrypted at rest, and forwards an APNs payload that the iOS
Notification Service Extension can decrypt.

The relay does **not** verify App Store purchases or App Store Server
Notifications. Raemote's private entitlement service owns those decisions and
synchronizes only a plan snapshot through the operator admin API.

## Run locally without an Apple account

```bash
cargo run -p raemote-push-relay -- \
  --listen 127.0.0.1:8787 \
  --database ./dev.sqlite \
  --mock-apns ./dev-apns.jsonl \
  --apns-topic com.example.raemote \
  --admin-token dev-admin-token-at-least-16 \
  --dev-server-node <64-hex-server-node-id> \
  --dev-server-token dev-token-at-least-16
```

The relay generates `dev.sqlite.master-key` next to the database if no
`--master-key`/`RAEMOTE_RELAY_MASTER_KEY` is supplied. Back it up; losing it
makes every stored APNs token unreadable and forces devices to re-register.

Point `raemoted` at the same machine:

```bash
raemote config set push.relay_url http://127.0.0.1:8787
raemote config set push.server_token dev-token-at-least-16
raemote config set push.server_id 00000000-0000-4000-8000-000000000002
raemote config set push.allow_insecure_loopback true
raemote config set push.enabled true
raemote reload
```

`--mock-apns` writes each outgoing request to the JSONL file. It can emulate
`200`, `410`, `413`, `429`, and `5xx` responses with `--mock-apns-status` and
`--mock-apns-reason`, so error cleanup and quota paths are testable without
Apple.

## Admin bootstrap

Admin commands operate directly on the SQLite database and are never exposed
on the public listener. They are useful for a self-hosted relay and for local
development.

```bash
cargo run -p raemote-push-relay -- admin create-account
cargo run -p raemote-push-relay -- admin enroll-server \
  --account-id <account-uuid> --node <server-node-id>
```

`create-account` creates an empty free account. `enroll-server` prints the
server token once. Store it in `raemoted`. `enroll-server` rotates the token
when the node is already enrolled under the same account, and refuses to move
a node between accounts.

Other admin commands:

```text
admin set-plan --account-id <uuid> --plan premium --status active --valid-until <unix>
admin set-suspended --account-id <uuid> --suspended true
admin revoke-server --server-id <uuid>
admin show-account --account-id <uuid>
admin delete-account --account-id <uuid>
```

## Operator HTTP API

The hosted control plane uses the same operations over HTTP. They are disabled
unless `--admin-token` (or `RAEMOTE_RELAY_ADMIN_TOKEN`) is configured. Use a
long random value and keep it on the private control-plane network.

```http
PUT /v1/admin/accounts/{account_id}
Authorization: Bearer <admin-token>
Content-Type: application/json

{"plan":"premium","status":"active","valid_until":1796860800}
```

```http
POST /v1/admin/accounts/{account_id}/servers/{node}/credential
Authorization: Bearer <admin-token>
Content-Type: application/json

{"server_id":"<stable-uuid>","rotate":true}
```

The response contains the one-time `server_token`. The relay stores only its
SHA-256.

```http
DELETE /v1/admin/accounts/{account_id}/servers/{node}
Authorization: Bearer <admin-token>
```

```http
DELETE /v1/admin/accounts/{account_id}
Authorization: Bearer <admin-token>
```

Account deletion and credential revocation are idempotent. A missing account
or already-revoked credential does not turn a control-plane retry into an
error.

## Data-plane routes

- `POST /v1/devices` registers an APNs token for the authenticated server.
- `DELETE /v1/devices/{device_id}` removes a binding.
- `POST /v1/push` accepts a signed, encrypted notification.
- `GET /v1/usage` returns the current plan/quota snapshot.
- `POST /v1/servers/{server_id}/entitlement` refreshes the server's cached
  plan snapshot.
- `GET /healthz` checks the database.

Server requests are authenticated with a server-scoped bearer token and an
Ed25519 signature over the method, path, timestamp, nonce, and exact body.

## Real APNs

```bash
cargo run -p raemote-push-relay -- \
  --listen 127.0.0.1:8787 \
  --database ./dev.sqlite \
  --apns-env development \
  --apns-key ./AuthKey_XXXXXXXXXX.p8 \
  --apns-key-id XXXXXXXXXX \
  --apns-team-id XXXXXXXXXX \
  --apns-topic top.raemote.connector \
  --admin-token <long-random-admin-token>
```

The `.p8` is an APNs Auth Key from the Apple Developer portal. Do not commit
it. Development builds use the sandbox host; TestFlight/App Store builds use
`--apns-env production`.

## Production notes

- Put TLS in front of the relay. Plain HTTP is accepted only for exact
  loopback hosts by `raemoted`.
- Keep the database, relay master key, APNs `.p8`, and admin token out of the
  git tree.
- The per-device rate limiter is in memory and assumes one relay instance.
  Move it to a shared store before running multiple instances.
- A self-hoster can use the admin CLI or the admin HTTP API to provision
  accounts and server credentials. No Apple IAP or entitlement service is
  needed.
- The relay enforces the plan snapshot it has. A stale snapshot must never be
  used by the control plane to grant a new purchase; the entitlement service
  is the source of truth.
