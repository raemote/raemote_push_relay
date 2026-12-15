# Raemote Push Relay

The self-hostable APNs relay for Raemote notifications.

`raemoted` encrypts each notification end to end with the phone's per-device
key and signs the request. This relay stores APNs device tokens encrypted at
rest, enforces account quotas and device bindings, and forwards ciphertext to
APNs. It never sees the notification title, body, app name, tap target, or SSH
username.

The repository ships two implementations of the same protocol and storage
model:

- a Rust server (`crates/raemote-push-relay`) for self-hosting;
- a Cloudflare Worker with D1 (`worker/`) for shared-edge deployment.

## Features

- signed push requests (server bearer token + Ed25519)
- encrypted device-token storage
- plan snapshots, daily quotas, per-device rate limits
- account / server / device bindings
- operator CLI and token-authenticated admin HTTP API
- local mock-APNs mode for development without an Apple account

## Build and test

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build --workspace --bins
```

## Run locally without an Apple account

```sh
cargo run -p raemote-push-relay -- \
  --listen 127.0.0.1:8787 \
  --database ./dev.sqlite \
  --mock-apns ./dev-apns.jsonl \
  --apns-topic top.raemote.connector \
  --admin-token dev-admin-token-at-least-16 \
  --dev-server-node <64-hex-server-node-id> \
  --dev-server-token dev-token-at-least-16
```

Point a development `raemoted` at it:

```sh
raemote config set push.relay_url http://127.0.0.1:8787
raemote config set push.server_token dev-token-at-least-16
raemote config set push.server_id 00000000-0000-4000-8000-000000000002
raemote config set push.allow_insecure_loopback true
raemote config set push.enabled true
raemote reload
```

Admin commands, the HTTP API, real APNs configuration, and plan details are in
[`crates/raemote-push-relay/README.md`](crates/raemote-push-relay/README.md).

## Cloudflare Workers deployment

The Worker uses D1 and shares the D1 schema and `worker/src/plan-policy.json`
with the Rust implementation. Plan limits live in `plan-policy.json` and are
also served at `GET /v1/admin/plans`.

```sh
cd worker
pnpm install
pnpm run typecheck
pnpm test
pnpm exec wrangler d1 migrations apply raemote-push-relay --remote

# Keep these out of git.
openssl rand -hex 32   # RELAY_MASTER_KEY
openssl rand -hex 32   # RELAY_ADMIN_TOKEN

cat ../secrets/AuthKey_<KEY_ID>.p8 | pnpm exec wrangler secret put APNS_KEY_P8
pnpm exec wrangler secret put APNS_KEY_ID
pnpm exec wrangler secret put APNS_TEAM_ID
pnpm exec wrangler secret put RELAY_MASTER_KEY
pnpm exec wrangler secret put RELAY_ADMIN_TOKEN

pnpm exec wrangler deploy
```

Set `APNS_ENVIRONMENT` in `worker/wrangler.jsonc` to `development` for a
sandbox APNs key or `production` for a Release build. The Worker needs no
`workers.dev` or preview hostname; `/v1/admin/*` is protected by
`RELAY_ADMIN_TOKEN`.

A daily cron removes expired nonces, stale idempotency records, expired
rate-limit buckets, and quota history older than 35 days.

## Deployment notes

- Terminate TLS in front of the relay. `raemoted` accepts plain HTTP only for
  exact loopback hosts.
- Keep the database, relay master key, APNs `.p8`, and admin token out of git.
- `/v1/admin/*` is disabled unless an admin token is configured.
- The Rust relay keeps its per-device rate limiter in memory and assumes one
  instance; the Worker stores rate limits in D1.

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE).
