import { authenticateAdmin } from "../auth";
import { deleteAccountRows } from "../db";
import { issueServerCredential, revokeServerCredential, upsertAccount } from "../admin";
import { ApiError, json } from "../errors";
import { parseJson, readBody, requireJson } from "../http";
import { PLAN_POLICY } from "../plans";
import { MAX_BODY_BYTES, validateUuid } from "../protocol";
import type { RouteHandler } from "../router";
import { createRuntime } from "../runtime";

interface AdminAccountBody {
  plan: string;
  status: string;
  valid_until?: number | null;
}

interface AdminCredentialBody {
  server_id?: string | null;
  rotate?: boolean;
}

function runtimeFor(env: Parameters<RouteHandler>[1]) {
  return createRuntime(env);
}

export const adminPlans: RouteHandler = async (request, env) => {
  const runtime = runtimeFor(env);
  authenticateAdmin(runtime, request);
  return json({ ok: true, ...PLAN_POLICY });
};

export const adminUpsertAccount: RouteHandler = async (request, env, _ctx, params) => {
  const runtime = runtimeFor(env);
  authenticateAdmin(runtime, request);
  validateUuid(params.account_id);
  requireJson(request);
  const body = await readBody(request, MAX_BODY_BYTES);
  const parsed = parseJson<AdminAccountBody>(body);
  const validUntil = parsed.valid_until ?? null;
  await upsertAccount(runtime.db, params.account_id, parsed.plan, parsed.status, validUntil);
  return json({ ok: true, account_id: params.account_id, plan: parsed.plan, status: parsed.status, valid_until: validUntil });
};

export const adminDeleteAccount: RouteHandler = async (request, env, _ctx, params) => {
  const runtime = runtimeFor(env);
  authenticateAdmin(runtime, request);
  validateUuid(params.account_id);
  const deleted = await deleteAccountRows(runtime.db, params.account_id);
  return json({ ok: true, account_id: params.account_id, deleted });
};

export const adminIssueCredential: RouteHandler = async (request, env, _ctx, params) => {
  const runtime = runtimeFor(env);
  authenticateAdmin(runtime, request);
  validateUuid(params.account_id);
  let parsed: AdminCredentialBody = {};
  if (request.headers.get("content-length") !== "0") {
    const body = await readBody(request, MAX_BODY_BYTES);
    if (body.length > 0) {
      requireJson(request);
      parsed = parseJson<AdminCredentialBody>(body);
    }
  }
  const issued = await issueServerCredential(
    runtime.db,
    params.account_id,
    params.node,
    parsed.server_id ?? null,
    parsed.rotate === true,
  );
  return json({ ok: true, account_id: params.account_id, ...issued });
};

export const adminRevokeCredential: RouteHandler = async (request, env, _ctx, params) => {
  const runtime = runtimeFor(env);
  authenticateAdmin(runtime, request);
  validateUuid(params.account_id);
  const revoked = await revokeServerCredential(runtime.db, params.account_id, params.node);
  return json({ ok: true, account_id: params.account_id, node: params.node, revoked });
};

export const adminOnlyGuard: RouteHandler = async () => {
  throw ApiError.notFound("not_found", "not found");
};
