import { describe, expect, it } from "vitest";
import { PLAN_LIMITS, effectivePlan, planLimits } from "../src/plans";
import type { AccountRow } from "../src/types";

const account = (overrides: Partial<AccountRow> = {}): AccountRow => ({
  id: "11111111-1111-4111-8111-111111111111",
  plan: "free",
  status: "active",
  valid_until: null,
  suspended: 0,
  ...overrides,
});

describe("relay plan policy", () => {
  it("keeps the free tier generous and the pro tier bounded", () => {
    expect(PLAN_LIMITS.free).toEqual({ push_per_day: 500, devices: 5, servers: 3 });
    expect(PLAN_LIMITS.pro).toEqual({ push_per_day: 5000, devices: 10, servers: 10 });
    expect(planLimits("unknown")).toEqual(PLAN_LIMITS.free);
  });

  it("fails closed when pro expires or the account is suspended", () => {
    expect(effectivePlan(account({ plan: "pro", status: "active", valid_until: 100 }), 99)).toMatchObject({
      plan: "pro",
      status: "active",
    });
    expect(effectivePlan(account({ plan: "pro", status: "active", valid_until: 100 }), 100)).toMatchObject({
      plan: "free",
      status: "expired",
    });
    expect(effectivePlan(account({ plan: "pro", status: "active", valid_until: 100, suspended: 1 }), 50)).toMatchObject({
      plan: "free",
      status: "suspended",
    });
  });
});
