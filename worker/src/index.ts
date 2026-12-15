import { errorResponse, json } from "./errors";
import {
  adminDeleteAccount,
  adminIssueCredential,
  adminPlans,
  adminRevokeCredential,
  adminUpsertAccount,
} from "./handlers/admin";
import { deleteDevice, registerDevice } from "./handlers/devices";
import { health } from "./handlers/health";
import { push } from "./handlers/push";
import { serverEntitlement, usage } from "./handlers/read";
import { matchRoute, route, type Route } from "./router";
import { utcDay } from "./time";
import type { Env } from "./types";

const routes: Route[] = [
  route("GET", "/healthz", health),
  route("GET", "/v1/admin/plans", adminPlans),
  route("PUT", "/v1/admin/accounts/:account_id", adminUpsertAccount),
  route("DELETE", "/v1/admin/accounts/:account_id", adminDeleteAccount),
  route("POST", "/v1/admin/accounts/:account_id/servers/:node/credential", adminIssueCredential),
  route("DELETE", "/v1/admin/accounts/:account_id/servers/:node", adminRevokeCredential),
  route("POST", "/v1/devices", registerDevice),
  route("DELETE", "/v1/devices/:device_id", deleteDevice),
  route("POST", "/v1/push", push),
  route("GET", "/v1/usage", usage),
  route("POST", "/v1/servers/:server_id/entitlement", serverEntitlement),
];

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const match = matchRoute(routes, request.method, url.pathname);
    if (!match) return json({ error: "not_found", message: "not found" }, 404);
    try {
      return await match.route.handler(request, env, ctx, match.params);
    } catch (error) {
      return errorResponse(error);
    }
  },

  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM nonces WHERE expires_at < ?").bind(now),
      env.DB.prepare("DELETE FROM idempotency WHERE created_at < ?").bind(now - 24 * 60 * 60),
      env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(now - 600),
      // Quota history is only needed for the current UTC day. Keep a short
      // audit window without letting D1 storage grow with account age.
      env.DB.prepare("DELETE FROM usage WHERE day < ?").bind(utcDay(now - 35 * 24 * 60 * 60)),
    ]);
  },
};
