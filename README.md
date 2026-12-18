# Raemote Push Relay

The self-hostable APNs relay for Raemote notifications, implemented as a
Cloudflare Worker with D1.

`raemoted` encrypts each notification end to end with the phone's per-device
key and signs the request. This relay stores APNs device tokens encrypted at
rest, enforces account quotas and device bindings, and forwards ciphertext to
APNs. It never sees the notification title, body, app name, tap target, or SSH
username.

## Features

- signed push requests (server bearer token + Ed25519)
- encrypted device-token storage
- plan snapshots, daily quotas, per-device rate limits
- account / server / device bindings
- token-authenticated admin HTTP API
- local mock-APNs mode for development without an Apple account

Plan limits are data, not code: `worker/src/plan-policy.json` defines the
canonical policy (`free`: 500 pushes/day, 5 devices, 3 servers; `pro`: 5000
pushes/day, 10 devices, 10 servers) and serves it through
`GET /v1/admin/plans`.

## Build and test

Everything lives in `worker/`:

```sh
cd worker
pnpm install
pnpm run typecheck
pnpm test
pnpm run dry-run
```

The tests run the Worker handlers against an in-memory SQLite-backed D1 shim,
covering signed push flow, idempotency, quota, rate limits, admin provisioning,
entitlement snapshots, invalid APNs tokens, and the frozen signature vector.

## Run locally without an Apple account

From `worker/`:

```sh
pnpm exec wrangler d1 migrations apply raemote-push-relay --local
cat > .dev.vars <<'EOF'
RELAY_MASTER_KEY=1111111111111111111111111111111111111111111111111111111111111111
RELAY_ADMIN_TOKEN=dev-admin-token-at-least-16
APNS_TOPIC=top.raemote.connector
APNS_ENVIRONMENT=development
APNS_MODE=mock
EOF
pnpm exec wrangler dev --port 8787
```

The mock sender accepts pushes without calling Apple. Set
`APNS_MOCK_STATUS=410` (or another APNs status) to exercise failure paths, or
remove `APNS_MODE` and provide the APNs secrets to send real notifications.

Provision a local account and server credential:

```sh
BASE=http://127.0.0.1:8787
ACCOUNT=11111111-1111-4111-8111-111111111111
NODE=<64-hex-server-node-id>
SERVER_ID=00000000-0000-4000-8000-000000000002

curl -sS -X PUT "$BASE/v1/admin/accounts/$ACCOUNT" \
  -H "Authorization: Bearer dev-admin-token-at-least-16" \
  -H "Content-Type: application/json" \
  -d '{"plan":"free","status":"active","valid_until":null}'

curl -sS -X POST "$BASE/v1/admin/accounts/$ACCOUNT/servers/$NODE/credential" \
  -H "Authorization: Bearer dev-admin-token-at-least-16" \
  -H "Content-Type: application/json" \
  -d "{\"server_id\":\"$SERVER_ID\",\"rotate\":false}"
```

Point a development `raemoted` at it with the returned `server_token`:

```sh
raemote config set push.relay_url http://127.0.0.1:8787
raemote config set push.server_token <server_token>
raemote config set push.server_id 00000000-0000-4000-8000-000000000002
raemote config set push.allow_insecure_loopback true
raemote config set push.enabled true
raemote reload
```

Admin API details are in [`docs/architecture.md`](docs/architecture.md).

## Production and sandbox deployments

Two Workers share this source, with separate D1 databases and domains so
sandbox devices never touch production APNs or quota state:

| Worker | Config | Domain | `APNS_ENVIRONMENT` |
| --- | --- | --- | --- |
| `raemote-push-relay` | `worker/wrangler.jsonc` | `raemote-push.pulsealkaid.com` | `production` |
| `raemote-push-relay-sandbox` | `worker/wrangler.sandbox.jsonc` | `raemote-push-sandbox.pulsealkaid.com` | `both` |

Production accepts only production APNs tokens and is used by the App Store
Release build. The sandbox worker accepts both development tokens (Debug
builds) and production tokens (TestFlight builds, whose distribution
entitlement is `aps-environment=production`), routing each device to the
matching Apple endpoint (`api.push.apple.com` or
`api.sandbox.push.apple.com`). One Apple APNs auth key (`.p8`) works for both
endpoints.

### Production Worker

```sh
cd worker
pnpm install
pnpm run typecheck
pnpm test
pnpm exec wrangler d1 migrations apply raemote-push-relay --remote

# Keep these out of git.
openssl rand -hex 32   # RELAY_MASTER_KEY
openssl rand -hex 32   # RELAY_ADMIN_TOKEN

cat <path-to-AuthKey_<KEY_ID>.p8> | pnpm exec wrangler secret put APNS_KEY_P8
pnpm exec wrangler secret put APNS_KEY_ID
pnpm exec wrangler secret put APNS_TEAM_ID
pnpm exec wrangler secret put RELAY_MASTER_KEY
pnpm exec wrangler secret put RELAY_ADMIN_TOKEN

pnpm exec wrangler deploy
```

`RELAY_ADMIN_TOKEN` must match `RELAY_ADMIN_TOKEN` on the production
`raemote_entitlement` Worker. `APNS_MODE` stays unset (live).

### Sandbox Worker

```sh
cd worker
# Once: create the D1 database and put its id into wrangler.sandbox.jsonc.
pnpm exec wrangler d1 create raemote-push-relay-sandbox
pnpm exec wrangler d1 migrations apply raemote-push-relay-sandbox --remote -c wrangler.sandbox.jsonc

cat <path-to-AuthKey_<KEY_ID>.p8> | pnpm exec wrangler secret put APNS_KEY_P8 -c wrangler.sandbox.jsonc
pnpm exec wrangler secret put APNS_KEY_ID -c wrangler.sandbox.jsonc
pnpm exec wrangler secret put APNS_TEAM_ID -c wrangler.sandbox.jsonc
openssl rand -hex 32 | pnpm exec wrangler secret put RELAY_MASTER_KEY -c wrangler.sandbox.jsonc
openssl rand -hex 32 | pnpm exec wrangler secret put RELAY_ADMIN_TOKEN -c wrangler.sandbox.jsonc

pnpm exec wrangler deploy -c wrangler.sandbox.jsonc
```

Its `RELAY_ADMIN_TOKEN` must match the sandbox `raemote_entitlement` Worker.
Debug and TestFlight builds and `raemote_entitlement-sandbox` use this Worker;
the App Store Release build and `raemote_entitlement` use the production
Worker.

### Deploy order for the environment switch

1. Create, seed secrets, and deploy `raemote-push-relay-sandbox`.
2. Deploy `raemote_entitlement` with `wrangler.sandbox.jsonc` (now bound to the
   sandbox relay).
3. Deploy `raemote-push-relay` with production `APNS_ENVIRONMENT=production`.
4. Deploy `raemote_entitlement` with `wrangler.jsonc`
   (`APPLE_ENVIRONMENT=production`). For the App Review window only, temporarily
   deploy it with `APPLE_ENVIRONMENT=both`, then restore `production` after
   approval.
5. Point App Store Connect's Production Server Notifications URL at
   `https://raemote-entitlement.pulsealkaid.com/v1/apple/notifications` and
   its Sandbox URL at the sandbox entitlement Worker. During the App Review
   window the Sandbox URL may also be pointed at production, then restored.

Self-hosting means deploying a single Worker to your own Cloudflare account with
your own D1 database and APNs key, setting `APNS_ENVIRONMENT` to match the app
build; it uses `APNS_MODE=mock` only for local development. The Worker needs no
`workers.dev` or preview hostname; `/v1/admin/*` is protected by
`RELAY_ADMIN_TOKEN` (disabled when unset).

A daily cron removes expired nonces, stale idempotency records, expired
rate-limit buckets, and quota history older than 35 days.

## Deployment notes

- Cloudflare terminates TLS on the custom domain. `raemoted` accepts plain
  HTTP only for exact loopback hosts.
- Keep the D1 databases, relay master keys, APNs `.p8`, and admin tokens out of
  git.
- Rate limits and quotas are stored in D1, so multiple Worker isolates share the
  same state.

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE).
