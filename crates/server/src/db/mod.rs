mod account;
mod attachments;
mod avatars;
mod calm;
mod consent;
mod contacts;
mod conversations;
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
