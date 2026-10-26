mod account;
mod attachments;
mod avatars;
mod calm;
mod consent;
mod contacts;
mod conversations;
mod e2e;
mod fade;
mod locations;
mod messages;
mod polls;
mod push;
mod reactions;
mod recovery;
mod reports;
mod scheduled;
mod search;
mod sessions;
mod users;

use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct User {
    pub id: i64,
    pub username: String,
}

#[derive(Clone)]
pub struct Db {
    pool: PgPool,
}

impl Db {
    /// Connects and applies any pending migrations from `migrations/`.
    pub async fn connect(url: &str) -> anyhow::Result<Self> {
        let pool = PgPoolOptions::new()
            .max_connections(10)
            .connect(url)
            .await?;
        sqlx::migrate!().run(&pool).await?;
        Ok(Self::from_pool(pool))
    }

    pub fn from_pool(pool: PgPool) -> Self {
        Self { pool }
    }

    /// For /api/health: the database answers.
    pub async fn ping(&self) -> bool {
        sqlx::query("SELECT 1").execute(&self.pool).await.is_ok()
    }
}

/// Before a deploy: checks that the database's migration history matches
/// this build, without changing anything. Returns a short report, or an
/// error saying why deploying now would fail or do harm.
pub async fn check_migrations(url: &str) -> anyhow::Result<String> {
    let pool = PgPoolOptions::new().max_connections(1).connect(url).await?;
    let migrator = sqlx::migrate!();
    let has_users: bool = sqlx::query_scalar("SELECT to_regclass('public.users') IS NOT NULL")
        .fetch_one(&pool)
        .await?;
    let has_history: bool =
        sqlx::query_scalar("SELECT to_regclass('public._sqlx_migrations') IS NOT NULL")
            .fetch_one(&pool)
            .await?;
    let applied: Vec<(i64, Vec<u8>, bool)> = if has_history {
        sqlx::query_as("SELECT version, checksum, success FROM _sqlx_migrations ORDER BY version")
            .fetch_all(&pool)
            .await?
    } else {
        Vec::new()
    };
    if applied.is_empty() {
        if has_users {
            anyhow::bail!(
                "the database has Kept's tables but no migration history: it was emptied or \
                 restored without it. Deploying would fail; do not deploy until this is fixed."
            );
        }
        return Ok(format!(
            "empty database: all {} migrations will run",
            migrator.iter().count()
        ));
    }
    for (version, checksum, success) in &applied {
        let Some(m) = migrator.iter().find(|m| m.version == *version) else {
            anyhow::bail!(
                "migration {version} is in the database but not in this build (an older build?)"
            );
        };
        if !success {
            anyhow::bail!("migration {version} is marked as failed in the database");
        }
        if m.checksum.as_ref() != checksum.as_slice() {
            anyhow::bail!(
                "migration {version} was changed after it was applied ({})",
                m.description
            );
        }
    }
    let pending: Vec<String> = migrator
        .iter()
        .filter(|m| !applied.iter().any(|(v, ..)| *v == m.version))
        .map(|m| format!("{} {}", m.version, m.description))
        .collect();
    let users: i64 = sqlx::query_scalar("SELECT count(*) FROM users")
        .fetch_one(&pool)
        .await?;
    Ok(format!(
        "{} migrations applied, {} to run{}; {users} accounts",
        applied.len(),
        pending.len(),
        if pending.is_empty() {
            String::new()
        } else {
            format!(" ({})", pending.join(", "))
        }
    ))
}

pub use account::AccountFootprint;
pub use attachments::{FileKeys, NewAttachment, StoredFile};
pub use avatars::AvatarImage;
pub use calm::QuietRow;
pub use contacts::ContactRow;
pub use conversations::Membership;
pub use fade::Faded;
pub use messages::{MediaKind, MessageMeta};
pub use polls::PollMeta;
pub use push::{AppTarget, PushTarget};
pub use scheduled::DueMessage;

pub fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock before 1970")
        .as_millis() as i64
}

#[cfg(test)]
async fn test_user(db: &Db, name: &str) -> User {
    let code = format!("code-{name}");
    db.create_user(name, "hash", 1234, &code)
        .await
        .unwrap()
        .unwrap()
}
