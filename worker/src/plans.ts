import policyJson from "./plan-policy.json";
import type { AccountRow, EffectivePlan, PlanLimits, PlanPolicy } from "./types";

/**
 * Canonical plan policy for the hosted and self-hosted relay. The entitlement
 * service reads this same policy through GET /v1/admin/plans instead of
 * carrying a second copy of the limits.
 */
export const PLAN_POLICY = policyJson as PlanPolicy;
export const PLAN_LIMITS = PLAN_POLICY.plans;

export function planLimits(plan: string): PlanLimits {
  return PLAN_LIMITS[plan] ?? PLAN_LIMITS.free;
}

export function effectivePlan(account: AccountRow, now: number): EffectivePlan {
  if (account.suspended !== 0 || account.status === "suspended") {
    return { plan: "free", status: "suspended", valid_until: null, limits: planLimits("free") };
  }
  const validUntil = account.valid_until === null ? null : Math.max(0, account.valid_until);
  const proActive =
    account.plan === "pro" &&
    (account.status === "active" || account.status === "grace") &&
    validUntil !== null &&
    validUntil > now;
  if (proActive) {
    return { plan: "pro", status: account.status, valid_until: validUntil, limits: planLimits("pro") };
  }
  return {
    plan: "free",
    status: account.plan === "pro" && account.status === "active" ? "expired" : account.status,
    valid_until: validUntil,
    limits: planLimits("free"),
  };
}

export function validateAccountState(plan: string, status: string, validUntil: number | null): void {
  if (plan !== "free" && plan !== "pro") throw new Error("plan must be free or pro");
  if (!["active", "grace", "expired", "refunded", "suspended"].includes(status)) {
    throw new Error("status must be active, grace, expired, refunded, or suspended");
  }
  if (plan === "pro" && (status === "active" || status === "grace") && validUntil === null) {
    throw new Error("pro active/grace requires valid_until");
  }
}
