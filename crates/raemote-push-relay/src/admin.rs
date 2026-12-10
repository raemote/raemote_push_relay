//! Operator account and credential administration.
//!
//! These operations are available through the local CLI and, when an admin
//! token is configured, through the operator-only HTTP API. Hosted Raemote
//! keeps App Store verification in a separate private entitlement service and
//! calls this API to synchronize plan state.

use anyhow::{Context, Result, bail};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Serialize;
use serde_json::json;

use crate::AdminCommand;
use crate::auth::hash_token;
use crate::db::{Account, Database, now_unix};
use crate::protocol::decode_lower_hex;

/// A newly issued server credential.
#[derive(Debug, Clone, Serialize)]
pub struct IssuedCredential {
    /// Relay-side server id.
    pub server_id: String,
    /// Server iroh node id.
    pub node: String,
    /// Plaintext bearer token. Shown once.
    pub server_token: String,
    /// Whether an existing credential was rotated.
    pub rotated: bool,
}

/// Run one admin CLI command against the configured database.
pub async fn run(db: &Database, command: AdminCommand) -> Result<()> {
    match command {
        AdminCommand::CreateAccount { account_id } => {
            let account_id = account_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            create_account(db, &account_id).await?;
            print_json(json!({
                "ok": true,
                "account_id": account_id,
                "plan": "free",
                "warning": "This account has no user-facing credential. The push relay is a data plane."
            }))?;
        }
        AdminCommand::EnrollServer {
            account_id,
            node,
            server_id,
        } => {
            let issued =
                issue_server_credential(db, &account_id, &node, server_id.as_deref(), true).await?;
            print_json(json!({
                "ok": true,
                "account_id": account_id,
                "server_id": issued.server_id,
                "node": issued.node,
                "server_token": issued.server_token,
                "rotated": issued.rotated,
                "warning": "The server token is shown once. Install it into raemoted."
            }))?;
        }
        AdminCommand::SetPlan {
            account_id,
            plan,
            status,
            valid_until,
        } => {
            let suspended = status == "suspended";
            validate_account_state(&plan, &status, valid_until)?;
            let result = sqlx::query(
                "UPDATE accounts SET plan = ?, status = ?, valid_until = ?, suspended = ?
                 WHERE id = ?",
            )
            .bind(&plan)
            .bind(&status)
            .bind(valid_until.map(|value| value as i64))
            .bind(i64::from(suspended))
            .bind(&account_id)
            .execute(db.pool())
            .await?;
            require_account(result.rows_affected(), &account_id)?;
            print_json(json!({
                "ok": true,
                "account_id": account_id,
                "plan": plan,
                "status": status,
                "valid_until": valid_until
            }))?;
        }
        AdminCommand::SetSuspended {
            account_id,
            suspended,
        } => {
            let result = sqlx::query(
                "UPDATE accounts
                 SET suspended = ?,
                     status = CASE WHEN ? = 1 THEN 'suspended' ELSE 'active' END
                 WHERE id = ?",
            )
            .bind(i64::from(suspended))
            .bind(i64::from(suspended))
            .bind(&account_id)
            .execute(db.pool())
            .await?;
            require_account(result.rows_affected(), &account_id)?;
            print_json(json!({
                "ok": true,
                "account_id": account_id,
                "suspended": suspended
            }))?;
        }
        AdminCommand::RevokeServer { server_id } => {
            let result = sqlx::query("UPDATE servers SET revoked = 1 WHERE server_id = ?")
                .bind(&server_id)
                .execute(db.pool())
                .await?;
            if result.rows_affected() == 0 {
                bail!("unknown server {server_id}");
            }
            print_json(json!({ "ok": true, "server_id": server_id, "revoked": true }))?;
        }
        AdminCommand::DeleteAccount { account_id } => {
            delete_account(db, &account_id).await?;
            print_json(json!({ "ok": true, "account_id": account_id, "deleted": true }))?;
        }
        AdminCommand::ShowAccount { account_id } => {
            let account: Option<(String, String, String, Option<i64>, i64, i64)> = sqlx::query_as(
                "SELECT id, plan, status, valid_until, suspended, created_at
                 FROM accounts WHERE id = ?",
            )
            .bind(&account_id)
            .fetch_optional(db.pool())
            .await?;
            let Some((id, plan, status, valid_until, suspended, created_at)) = account else {
                bail!("unknown account {account_id}");
            };
            let servers: (i64,) =
                sqlx::query_as("SELECT COUNT(*) FROM servers WHERE account_id = ? AND revoked = 0")
                    .bind(&account_id)
                    .fetch_one(db.pool())
                    .await?;
            let devices: (i64,) =
                sqlx::query_as("SELECT COUNT(*) FROM devices WHERE account_id = ? AND invalid = 0")
                    .bind(&account_id)
                    .fetch_one(db.pool())
                    .await?;
            let usage: Option<(i64,)> =
                sqlx::query_as("SELECT count FROM usage WHERE account_id = ? AND day = ?")
                    .bind(&account_id)
                    .bind(crate::db::utc_day(now_unix()))
                    .fetch_optional(db.pool())
                    .await?;
            print_json(json!({
                "ok": true,
                "account_id": id,
                "plan": plan,
                "status": status,
                "valid_until": valid_until,
                "suspended": suspended != 0,
                "created_at": created_at,
                "servers": servers.0,
                "devices": devices.0,
                "used_today": usage.map(|row| row.0).unwrap_or(0)
            }))?;
        }
    }
    Ok(())
}

/// Create an empty free account.
pub async fn create_account(db: &Database, account_id: &str) -> Result<()> {
    protocol_uuid(account_id)?;
    sqlx::query(
        "INSERT INTO accounts
            (id, plan, status, valid_until, suspended, created_at)
         VALUES (?, 'free', 'active', NULL, 0, ?)",
    )
    .bind(account_id)
    .bind(now_unix() as i64)
    .execute(db.pool())
    .await
    .context("account id already exists")?;
    Ok(())
}

/// Create or replace an account plan snapshot.
pub async fn upsert_account(
    db: &Database,
    account_id: &str,
    plan: &str,
    status: &str,
    valid_until: Option<u64>,
) -> Result<()> {
    protocol_uuid(account_id)?;
    validate_account_state(plan, status, valid_until)?;
    let suspended = i64::from(status == "suspended");
    sqlx::query(
        "INSERT INTO accounts
            (id, plan, status, valid_until, suspended, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
            plan = excluded.plan,
            status = excluded.status,
            valid_until = excluded.valid_until,
            suspended = excluded.suspended",
    )
    .bind(account_id)
    .bind(plan)
    .bind(status)
    .bind(valid_until.map(|value| value as i64))
    .bind(suspended)
    .bind(now_unix() as i64)
    .execute(db.pool())
    .await?;
    Ok(())
}

/// Create or rotate a server credential for one iroh node.
pub async fn issue_server_credential(
    db: &Database,
    account_id: &str,
    node: &str,
    requested_server_id: Option<&str>,
    rotate: bool,
) -> Result<IssuedCredential> {
    protocol_uuid(account_id)?;
    let node = normalize_node(node)?;
    let account: Option<Account> = sqlx::query_as(
        "SELECT id, plan, status, valid_until, suspended
         FROM accounts WHERE id = ?",
    )
    .bind(account_id)
    .fetch_optional(db.pool())
    .await?;
    let Some(account) = account else {
        bail!("unknown account {account_id}");
    };
    let effective = account.effective(now_unix());
    let existing: Option<(String, String, i64)> =
        sqlx::query_as("SELECT server_id, account_id, revoked FROM servers WHERE node = ?")
            .bind(&node)
            .fetch_optional(db.pool())
            .await?;

    let token = random_token();
    let token_hash = hash_token(&token);
    if let Some((server_id, owner_id, _revoked)) = existing {
        if owner_id != account.id {
            bail!("node is already enrolled under a different account");
        }
        if let Some(requested) = requested_server_id
            && requested != server_id
        {
            bail!("node is already enrolled with server id {server_id}");
        }
        if !rotate {
            bail!("this server already has a credential; rotate it to replace the token");
        }
        sqlx::query("UPDATE servers SET token_hash = ?, revoked = 0 WHERE server_id = ?")
            .bind(&token_hash)
            .bind(&server_id)
            .execute(db.pool())
            .await?;
        return Ok(IssuedCredential {
            server_id,
            node,
            server_token: token,
            rotated: true,
        });
    }

    let (active_servers,): (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM servers WHERE account_id = ? AND revoked = 0")
            .bind(&account.id)
            .fetch_one(db.pool())
            .await?;
    if active_servers.max(0) as u64 >= effective.limits.servers {
        bail!(
            "the {} plan allows {} registered server(s)",
            effective.plan,
            effective.limits.servers
        );
    }

    let server_id = requested_server_id
        .map(str::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    protocol_uuid(&server_id)?;
    let taken: Option<(String,)> =
        sqlx::query_as("SELECT server_id FROM servers WHERE server_id = ?")
            .bind(&server_id)
            .fetch_optional(db.pool())
            .await?;
    if taken.is_some() {
        bail!("server id {server_id} is already in use");
    }
    sqlx::query(
        "INSERT INTO servers
            (server_id, account_id, node, token_hash, created_at, revoked)
         VALUES (?, ?, ?, ?, ?, 0)",
    )
    .bind(&server_id)
    .bind(&account.id)
    .bind(&node)
    .bind(&token_hash)
    .bind(now_unix() as i64)
    .execute(db.pool())
    .await?;
    Ok(IssuedCredential {
        server_id,
        node,
        server_token: token,
        rotated: false,
    })
}

/// Mark one server credential revoked. Returns whether a row changed.
pub async fn revoke_server_credential(db: &Database, account_id: &str, node: &str) -> Result<bool> {
    protocol_uuid(account_id)?;
    let node = normalize_node(node)?;
    let result = sqlx::query(
        "UPDATE servers SET revoked = 1 WHERE account_id = ? AND node = ? AND revoked = 0",
    )
    .bind(account_id)
    .bind(&node)
    .execute(db.pool())
    .await?;
    Ok(result.rows_affected() != 0)
}

/// Create the account/server pair used by the no-server local development path.
pub async fn bootstrap_dev_server(
    db: &Database,
    account_id: &str,
    node: &str,
    token: &str,
    server_id: &str,
) -> Result<()> {
    protocol_uuid(account_id)?;
    protocol_uuid(server_id)?;
    let node = normalize_node(node)?;
    if token.len() < 8 || token.chars().any(|c| c.is_whitespace() || c.is_control()) {
        bail!("--dev-server-token must be at least 8 non-whitespace characters");
    }
    sqlx::query(
        "INSERT INTO accounts
            (id, plan, status, valid_until, suspended, created_at)
         VALUES (?, 'free', 'active', NULL, 0, ?)
         ON CONFLICT(id) DO NOTHING",
    )
    .bind(account_id)
    .bind(now_unix() as i64)
    .execute(db.pool())
    .await?;
    let token_hash = hash_token(token);
    sqlx::query(
        "INSERT INTO servers
            (server_id, account_id, node, token_hash, created_at, revoked)
         VALUES (?, ?, ?, ?, ?, 0)
         ON CONFLICT(server_id) DO UPDATE SET
            account_id = excluded.account_id,
            node = excluded.node,
            token_hash = excluded.token_hash,
            revoked = 0",
    )
    .bind(server_id)
    .bind(account_id)
    .bind(node)
    .bind(token_hash)
    .bind(now_unix() as i64)
    .execute(db.pool())
    .await?;
    Ok(())
}

/// Delete an account and every relay row that belongs to it.
pub async fn delete_account(db: &Database, account_id: &str) -> Result<()> {
    let mut tx = db.pool().begin().await?;
    sqlx::query("DELETE FROM bindings WHERE account_id = ?")
        .bind(account_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM devices WHERE account_id = ?")
        .bind(account_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "DELETE FROM nonces WHERE server_id IN
            (SELECT server_id FROM servers WHERE account_id = ?)",
    )
    .bind(account_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM idempotency WHERE server_id IN
            (SELECT server_id FROM servers WHERE account_id = ?)",
    )
    .bind(account_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM servers WHERE account_id = ?")
        .bind(account_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM usage WHERE account_id = ?")
        .bind(account_id)
        .execute(&mut *tx)
        .await?;
    let result = sqlx::query("DELETE FROM accounts WHERE id = ?")
        .bind(account_id)
        .execute(&mut *tx)
        .await?;
    let existed = result.rows_affected() != 0;
    tx.commit().await?;
    if !existed {
        bail!("unknown account {account_id}");
    }
    Ok(())
}

/// Validate a 32-byte Ed25519 public key in lowercase hex.
pub fn normalize_node(node: &str) -> Result<String> {
    let node = node.trim();
    if node.len() != 64
        || !node
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        bail!("node must be 64 lowercase hex characters");
    }
    let bytes = decode_lower_hex(node)?;
    ed25519_dalek::VerifyingKey::from_bytes(
        &bytes
            .try_into()
            .map_err(|_| anyhow::anyhow!("node must be 32 bytes"))?,
    )
    .context("node is not a valid Ed25519 public key")?;
    Ok(node.to_string())
}

fn validate_account_state(plan: &str, status: &str, valid_until: Option<u64>) -> Result<()> {
    if !matches!(plan, "free" | "premium") {
        bail!("plan must be free or premium");
    }
    if !matches!(
        status,
        "active" | "grace" | "expired" | "refunded" | "suspended"
    ) {
        bail!("status must be active, grace, expired, refunded, or suspended");
    }
    if plan == "premium" && matches!(status, "active" | "grace") && valid_until.is_none() {
        bail!("premium active/grace requires valid_until");
    }
    Ok(())
}

fn random_token() -> String {
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}

fn protocol_uuid(value: &str) -> Result<()> {
    crate::protocol::validate_uuid(value)
}

fn require_account(rows: u64, account_id: &str) -> Result<()> {
    if rows == 0 {
        bail!("unknown account {account_id}");
    }
    Ok(())
}

fn print_json(value: serde_json::Value) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(&value)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;

    #[tokio::test]
    async fn dev_bootstrap_is_idempotent_and_rotates_the_token() {
        let db = Database::open(std::path::Path::new(":memory:"))
            .await
            .unwrap();
        let node = "03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8";
        bootstrap_dev_server(
            &db,
            "00000000-0000-4000-8000-000000000001",
            node,
            "first-token",
            "00000000-0000-4000-8000-000000000002",
        )
        .await
        .unwrap();
        bootstrap_dev_server(
            &db,
            "00000000-0000-4000-8000-000000000001",
            node,
            "second-token",
            "00000000-0000-4000-8000-000000000002",
        )
        .await
        .unwrap();
        let rows: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM servers")
            .fetch_one(db.pool())
            .await
            .unwrap();
        assert_eq!(rows.0, 1);
    }

    #[tokio::test]
    async fn account_plan_updates_are_upserts() {
        let db = Database::open(std::path::Path::new(":memory:"))
            .await
            .unwrap();
        let account = "00000000-0000-4000-8000-000000000001";
        upsert_account(&db, account, "free", "active", None)
            .await
            .unwrap();
        upsert_account(&db, account, "premium", "active", Some(now_unix() + 3600))
            .await
            .unwrap();
        let row: (String, String) =
            sqlx::query_as("SELECT plan, status FROM accounts WHERE id = ?")
                .bind(account)
                .fetch_one(db.pool())
                .await
                .unwrap();
        assert_eq!(row, ("premium".into(), "active".into()));
    }
}
