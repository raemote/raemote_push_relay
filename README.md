# Raemote Push Relay

The public, self-hostable APNs data plane for Raemote notifications.

Raemote is an open-source product. This repository contains the relay that a
service operator can run; it is deliberately separate from
[`raemote_cli`](https://github.com/raemote/raemote_cli) and from Raemote's
private entitlement service. The relay is public so that self-hosters can run
the same delivery path, audit it, and leave the hosted service without losing
the product.

## What the relay does

- accepts signed push requests from `raemoted`;
- stores APNs device tokens encrypted at rest;
- enforces the account plan snapshot, daily quota, per-device rate limit, and
  server/device binding;
- forwards only ciphertext to APNs;
- exposes an operator-only admin API for plan synchronization and server
  credential issuance.

## What it deliberately does not do

- It never sees the notification title, content, app name, tap target, or SSH
  username. `raemoted` encrypts them end-to-end with a per-device AES-256-GCM
  key; the relay forwards the ciphertext and the iOS Notification Service
  Extension decrypts it.
- It does not verify App Store purchases or App Store Server Notifications.
  That is the job of Raemote's private entitlement service.
- It does not hold Apple IAP credentials, account master keys, or user login
  credentials.

## Components

| Component | Role | In this repository? | Self-hostable? |
| --- | --- | --- | --- |
| `raemote-push-relay` | APNs delivery, device bindings, signed-push verification, quota | yes | yes |
| entitlement service | App Store verification, anonymous account, plan decisions, server-credential issuance | no, private | not required |
| Pro iroh relay | future paid iroh relay | no, planned | yes, with its own auth |

## Hosted vs self-hosted

- **Hosted free:** N0 public iroh relay + free-tier Raemote push relay.
- **Hosted Pro:** the private entitlement service verifies the purchase and
  calls this relay's admin API to synchronize the Pro plan. The relay
  enforces the result.
- **Self-hosted:** the operator runs this relay with its own APNs credentials
  and issues server tokens through the local admin CLI or the admin HTTP API.
  No entitlement service is required.

## Build and test

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build --workspace --bins
```

## Cloudflare Workers deployment

The hosted relay can run as a Cloudflare Worker with D1. The Worker is the
same protocol and storage model as the self-hosted Rust server; the Worker D1
migration and `worker/src/plan-policy.json` are the canonical shared contracts.

```sh
cd worker
pnpm install
pnpm run typecheck
pnpm test
pnpm exec wrangler d1 migrations apply raemote-push-relay --remote

# Generate these once and keep them out of git. RELAY_ADMIN_TOKEN must be the
# same value configured in the private entitlement Worker.
openssl rand -hex 32   # RELAY_MASTER_KEY
openssl rand -hex 32   # RELAY_ADMIN_TOKEN

cat ../secrets/AuthKey_<KEY_ID>.p8 | pnpm exec wrangler secret put APNS_KEY_P8
pnpm exec wrangler secret put APNS_KEY_ID
pnpm exec wrangler secret put APNS_TEAM_ID
pnpm exec wrangler secret put RELAY_MASTER_KEY
pnpm exec wrangler secret put RELAY_ADMIN_TOKEN

pnpm exec wrangler deploy
```

The Worker publishes only `https://raemote-push.pulsealkaid.com`. It has no
`workers.dev` or preview URL. `/v1/admin/*` remains token-authenticated and is
intended for the private entitlement service or a self-hoster's operator;
there is no separate public admin hostname.

`APNS_ENVIRONMENT` in `worker/wrangler.jsonc` starts as `development` for a
sandbox key. Change it to `production` together with the production APNs key
before shipping a Release build. `worker/src/plan-policy.json` is the single
source for plan limits; the entitlement service reads it through
`GET /v1/admin/plans`.

The daily Worker cron removes expired nonces, stale idempotency records,
expired rate-limit buckets, and quota history older than 35 days, so D1 growth
is bounded by active accounts rather than account age.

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

The full walkthrough, admin commands, admin HTTP API, APNs setup, and quota
details are in
[`crates/raemote-push-relay/README.md`](crates/raemote-push-relay/README.md).

## Security notes

- Put TLS in front of the relay in production. Plain HTTP is accepted only for
  exact loopback hosts by `raemoted`.
- Keep the database, relay master key, APNs `.p8`, and admin token out of the
  git tree.
- The admin token is a high-value bearer credential. Rotate it, keep it on the
  private control-plane network, and never expose `/v1/admin` to the public
  listener.
- The Rust relay's per-device rate limiter is in memory and assumes one relay
  instance. The Worker uses D1 for the same limiter so it can run on
  Cloudflare's shared edge.

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE).
