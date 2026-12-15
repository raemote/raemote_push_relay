import { MockApnsSender, createApnsSender, parseEnvironment } from "./apns";
import { requireMasterKey } from "./crypto";
import { validateTopic } from "./protocol";
import type { Env, Runtime } from "./types";

export function createRuntime(env: Env): Runtime {
  const master = requireMasterKey(env.RELAY_MASTER_KEY);
  const apnsEnvironment = parseEnvironment(env.APNS_ENVIRONMENT);
  const topics = env.APNS_TOPIC.split(",").map((topic) => topic.trim()).filter(Boolean);
  if (topics.length === 0) throw new Error("APNS_TOPIC must contain at least one topic");
  for (const topic of topics) validateTopic(topic);

  const adminToken = env.RELAY_ADMIN_TOKEN;
  if (adminToken && (adminToken.length < 16 || /\s/.test(adminToken))) {
    throw new Error("RELAY_ADMIN_TOKEN must be at least 16 non-whitespace characters");
  }

  let apns;
  if (env.APNS_MODE === "mock") {
    const status = env.APNS_MOCK_STATUS === undefined ? 200 : Number(env.APNS_MOCK_STATUS);
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      throw new Error("APNS_MOCK_STATUS must be an HTTP status code");
    }
    apns = new MockApnsSender(status, env.APNS_MOCK_REASON ?? "");
  } else if (env.APNS_MODE === undefined || env.APNS_MODE === "live") {
    apns = createApnsSender(env.APNS_KEY_P8, env.APNS_KEY_ID, env.APNS_TEAM_ID, apnsEnvironment);
  } else {
    throw new Error("APNS_MODE must be live or mock");
  }

  return {
    env,
    db: env.DB,
    master,
    apns,
    topics,
    apnsEnvironment,
    adminToken,
  };
}
