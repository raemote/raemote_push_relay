import { json } from "../errors";
import type { RouteHandler } from "../router";

export const health: RouteHandler = async (_request, env) => {
  try {
    await env.DB.prepare("SELECT 1").first();
  } catch (error) {
    console.error("health check database failure", error);
    return json({ ok: false, service: "raemote-push-relay", error: "database_unavailable" }, 503);
  }
  return json({ ok: true, service: "raemote-push-relay", version: "0.1.0" });
};
