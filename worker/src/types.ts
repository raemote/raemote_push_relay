export interface Env {
  DB: D1Database;
  APNS_TOPIC: string;
  APNS_ENVIRONMENT: "development" | "production" | "both";
  APNS_KEY_P8?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  /** "mock" makes local development accept pushes without calling Apple. */
  APNS_MODE?: "live" | "mock";
  APNS_MOCK_STATUS?: string;
  APNS_MOCK_REASON?: string;
  RELAY_MASTER_KEY: string;
  RELAY_ADMIN_TOKEN?: string;
}

export interface AccountRow {
  id: string;
  plan: string;
  status: string;
  valid_until: number | null;
  suspended: number;
}

export interface ServerRow {
  server_id: string;
  account_id: string;
  node: string;
  token_hash: string;
  revoked: number;
}

export interface DeviceRow {
  device_id: string;
  account_id: string;
  token_ciphertext: ArrayBuffer;
  token_fingerprint: string;
  environment: string;
  topic: string;
  invalid: number;
}

export interface PlanLimits {
  push_per_day: number;
  devices: number;
  servers: number;
}

export interface PlanPolicy {
  version: number;
  plans: Record<string, PlanLimits>;
}

export interface EffectivePlan {
  plan: "free" | "pro";
  status: string;
  valid_until: number | null;
  limits: PlanLimits;
}

export interface Runtime {
  env: Env;
  db: D1Database;
  master: import("./crypto").MasterKey;
  apns: import("./apns").ApnsSender;
  topics: string[];
  apnsEnvironment: import("./apns").RelayApnsEnvironment;
  adminToken?: string;
}
