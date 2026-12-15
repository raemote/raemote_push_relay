import { createApnsSender, parseEnvironment } from "./apns";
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

  return {
    env,
    db: env.DB,
    master,
    apns: createApnsSender(env.APNS_KEY_P8, env.APNS_KEY_ID, env.APNS_TEAM_ID, apnsEnvironment),
    topics,
    apnsEnvironment,
    adminToken,
  };
}
