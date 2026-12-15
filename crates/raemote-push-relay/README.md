# Raemote Push Relay

The self-hostable APNs relay for Raemote notifications.

`raemoted` encrypts notification content with the phone's per-device
AES-256-GCM key and signs each request. The relay stores APNs tokens encrypted
at rest and forwards ciphertext to APNs. Notification plaintext never reaches
the relay. Plans are operator-managed snapshots; the relay enforces the snapshot
it holds.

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
`--master-key` / `RAEMOTE_RELAY_MASTER_KEY` is supplied. Back it up: losing it
makes stored APNs tokens unreadable, and devices must register again.

Point `raemoted` at the relay:

```bash
raemote config set push.relay_url http://127.0.0.1:8787
raemote config set push.server_token dev-token-at-least-16
raemote config set push.server_id 00000000-0000-4000-8000-000000000002
raemote config set push.allow_insecure_loopback true
raemote config set push.enabled true
raemote reload
```

`--mock-apns` appends each outgoing request to a JSONL file. Use
`--mock-apns-status` and `--mock-apns-reason` to emulate `200`, `410`, `413`,
`429`, or `5xx` responses for error and quota testing.

## Admin bootstrap

Admin commands operate directly on SQLite and are never exposed on the public
listener.

```bash
cargo run -p raemote-push-relay -- admin create-account
cargo run -p raemote-push-relay -- admin enroll-server \
  --account-id <account-uuid> --node <server-node-id>
```

`create-account` creates a free account. `enroll-server` prints the server token
once and stores only its SHA-256. It rotates the token when the node is already
enrolled under the same account and refuses to move a node between accounts.

Other admin commands:

```text
admin set-plan --account-id <uuid> --plan pro --status active --valid-until <unix>
admin set-suspended --account-id <uuid> --suspended true
admin revoke-server --server-id <uuid>
admin show-account --account-id <uuid>
admin delete-account --account-id <uuid>
```

## Operator HTTP API

Enabled when `--admin-token` (or `RAEMOTE_RELAY_ADMIN_TOKEN`) is set. Send the
token in `Authorization: Bearer <admin-token>`.

```http
PUT /v1/admin/accounts/{account_id}
Content-Type: application/json

{"plan":"pro","status":"active","valid_until":1796860800}
```

```http
POST /v1/admin/accounts/{account_id}/servers/{node}/credential
Content-Type: application/json

{"server_id":"<stable-uuid>","rotate":true}
```

The response contains the one-time `server_token`; the relay stores only its
SHA-256.

```http
DELETE /v1/admin/accounts/{account_id}/servers/{node}
DELETE /v1/admin/accounts/{account_id}
```

Account deletion and credential revocation are idempotent.

## Data-plane routes

- `POST /v1/devices` — register an APNs token for the authenticated server.
- `DELETE /v1/devices/{device_id}` — remove a binding.
- `POST /v1/push` — send a signed, encrypted notification.
- `GET /v1/usage` — return the current plan/quota snapshot.
- `POST /v1/servers/{server_id}/entitlement` — refresh the server's cached
  plan snapshot.
- `GET /healthz` — check the database.

Server requests authenticate with a server-scoped bearer token and an Ed25519
signature over the method, path, timestamp, nonce, and exact body.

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

Use the Apple Developer portal's APNs Auth Key. Development builds use the
sandbox APNs host; TestFlight and App Store builds use `--apns-env production`.

## Production notes

- Terminate TLS in front of the relay. `raemoted` accepts plain HTTP only for
  exact loopback hosts.
- Keep the database, relay master key, APNs `.p8`, and admin token out of git.
- The per-device rate limiter is in memory and assumes one relay instance; use
  a shared store before running multiple instances.
- Operators can provision accounts and server credentials through the admin CLI
  or HTTP API.
