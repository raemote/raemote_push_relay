//! SQLite schema and shared row types for the public push relay.
//!
//! The relay stores only delivery state: account plan snapshots, server
//! credential hashes, APNs device bindings, usage, and replay/idempotency
//! records. App Store purchase verification and account authentication live in
//! the separate private entitlement service.

use std::path::Path;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};

/// Account plan snapshot supplied by the operator or entitlement service.
#[allow(dead_code)]
#[derive(Debug, Clone, FromRow)]
pub struct Account {
    /// Opaque account id.
    pub id: String,
    /// `free` or `pro`.
    pub plan: String,
    /// `active`, `grace`, `expired`, `refunded`, or `suspended`.
    pub status: String,
    /// Paid-period end.
    pub valid_until: Option<i64>,
    /// Abuse suspension flag.
    pub suspended: i64,
}

/// Server enrollment row.
#[allow(dead_code)]
#[derive(Debug, Clone, FromRow)]
pub struct Server {
    /// Relay-side server id.
    pub server_id: String,
    /// Owning account.
    pub account_id: String,
    /// Server iroh node id (Ed25519 public key hex).
    pub node: String,
    /// SHA-256 of the server token.
    pub token_hash: String,
    /// Revoked flag.
    pub revoked: i64,
}

/// Registered APNs device.
#[allow(dead_code)]
#[derive(Debug, Clone, FromRow)]
pub struct Device {
    /// Opaque relay device id.
    pub device_id: String,
    /// Owning account.
    pub account_id: String,
    /// Encrypted APNs token.
    pub token_ciphertext: Vec<u8>,
    /// HMAC fingerprint for deduplication.
    pub token_fingerprint: String,
    /// `development` or `production`.
    pub environment: String,
    /// APNs topic.
    pub topic: String,
    /// Invalid-token flag.
    pub invalid: i64,
}

/// Plan limits, serialized verbatim to clients.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct PlanLimits {
    /// Notifications per UTC day.
    pub push_per_day: u64,
    /// Registered devices.
    pub devices: u64,
    /// Registered servers.
    pub servers: u64,
}

#[derive(Debug, Deserialize)]
struct PlanPolicy {
    #[allow(dead_code)]
    version: u32,
    plans: std::collections::BTreeMap<String, PlanLimits>,
}

fn plan_policy() -> &'static PlanPolicy {
    static POLICY: OnceLock<PlanPolicy> = OnceLock::new();
    POLICY.get_or_init(|| {
        serde_json::from_str(include_str!("../../../worker/src/plan-policy.json"))
            .expect("worker plan policy must be valid JSON")
    })
}

/// Effective plan after applying expiry and suspension rules.
#[derive(Debug, Clone)]
pub struct EffectivePlan {
    /// Effective plan (`free` or `pro`).
    pub plan: String,
    /// Effective status.
    pub status: String,
    /// Paid-period end, when known.
    pub valid_until: Option<u64>,
    /// Effective limits.
    pub limits: PlanLimits,
}

impl Account {
    /// Apply expiry and suspension rules. The entitlement service is the source
    /// of truth, but the relay fails closed if its snapshot is stale.
    pub fn effective(&self, now: u64) -> EffectivePlan {
        if self.suspended != 0 || self.status == "suspended" {
            return EffectivePlan {
                plan: "free".into(),
                status: "suspended".into(),
                valid_until: None,
                limits: plan_limits("free"),
            };
        }
        let valid_until = self.valid_until.map(|value| value.max(0) as u64);
        let pro_active = self.plan == "pro"
            && matches!(self.status.as_str(), "active" | "grace")
            && valid_until.is_some_and(|end| end > now);
        if pro_active {
            EffectivePlan {
                plan: "pro".into(),
                status: self.status.clone(),
                valid_until,
                limits: plan_limits("pro"),
            }
        } else {
            let status = if self.plan == "pro" && self.status == "active" {
                "expired".to_string()
            } else {
                self.status.clone()
            };
            EffectivePlan {
                plan: "free".into(),
                status,
                valid_until,
                limits: plan_limits("free"),
            }
        }
    }
}

/// Limits for a plan.
pub fn plan_limits(plan: &str) -> PlanLimits {
    let policy = plan_policy();
    policy
        .plans
        .get(plan)
        .or_else(|| policy.plans.get("free"))
        .expect("plan policy must define the free tier")
        .clone()
}

/// SQLite handle.
#[derive(Clone)]
pub struct Database {
    pool: sqlx::SqlitePool,
}

impl Database {
    /// Open (creating if needed) and migrate a SQLite database.
    pub async fn open(path: &Path) -> Result<Self> {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .foreign_keys(true);
        let max_connections = if path == Path::new(":memory:") { 1 } else { 5 };
        let pool = SqlitePoolOptions::new()
            .max_connections(max_connections)
            .connect_with(options)
            .await
            .with_context(|| format!("open SQLite database {}", path.display()))?;
        let db = Self { pool };
        db.migrate().await?;
        Ok(db)
    }

    /// The underlying pool (handlers use small runtime queries).
    pub fn pool(&self) -> &sqlx::SqlitePool {
        &self.pool
    }

    async fn migrate(&self) -> Result<()> {
        // Keep the Worker migration as the one schema source. This file is
        // shared by the Cloudflare Worker and the self-hosted Rust relay.
        let schema = include_str!("../../../worker/migrations/0001_initial.sql");
        sqlx::raw_sql(schema).execute(&self.pool).await?;
        let maintenance = include_str!("../../../worker/migrations/0002_usage_retention_index.sql");
        sqlx::raw_sql(maintenance).execute(&self.pool).await?;
        let rename_plan = include_str!("../../../worker/migrations/0003_rename_plan_premium_to_pro.sql");
        sqlx::raw_sql(rename_plan).execute(&self.pool).await?;
        Ok(())
    }
}

/// Current Unix seconds.
pub fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

/// UTC day (`YYYY-MM-DD`) for quota accounting.
pub fn utc_day(now: u64) -> String {
    chrono::DateTime::from_timestamp(now as i64, 0)
        .unwrap_or_else(|| chrono::DateTime::from_timestamp(0, 0).unwrap())
        .format("%Y-%m-%d")
        .to_string()
}

/// Next UTC midnight.
pub fn next_midnight(now: u64) -> u64 {
    let datetime = chrono::DateTime::from_timestamp(now as i64, 0)
        .unwrap_or_else(|| chrono::DateTime::from_timestamp(0, 0).unwrap());
    let next = (datetime.date_naive() + chrono::Days::new(1))
        .and_hms_opt(0, 0, 0)
        .expect("midnight is valid");
    next.and_utc().timestamp().max(0) as u64
}
