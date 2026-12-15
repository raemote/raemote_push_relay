import { authenticateSigned } from "../auth";
import { usageJson, usageToday } from "../db";
import { ApiError, json } from "../errors";
import { effectivePlan } from "../plans";
import { validateUuid } from "../protocol";
import { nowUnix } from "../time";
import type { RouteHandler } from "../router";
import { createRuntime } from "../runtime";

export const usage: RouteHandler = async (request, env) => {
  const runtime = createRuntime(env);
  const url = new URL(request.url);
  const body = new Uint8Array();
  const { account } = await authenticateSigned(runtime, request, "GET", url.pathname, body);
  const now = nowUnix();
  const effective = effectivePlan(account, now);
  const used = await usageToday(runtime.db, account.id, now);
  return json(usageJson(effective, used, now));
};

export const serverEntitlement: RouteHandler = async (request, env, _ctx, params) => {
  validateUuid(params.server_id);
  const runtime = createRuntime(env);
  const url = new URL(request.url);
  const body = new Uint8Array();
  const { server, account } = await authenticateSigned(runtime, request, "POST", url.pathname, body);
  if (server.server_id !== params.server_id) {
    throw ApiError.notFound("server_not_found", "this credential is not scoped to that server");
  }
  const effective = effectivePlan(account, nowUnix());
  return json({
    account_id: account.id,
    plan: effective.plan,
    status: effective.status,
    valid_until: effective.valid_until,
    limits: effective.limits,
  });
};
