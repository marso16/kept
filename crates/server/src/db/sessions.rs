use super::{Db, User};

impl Db {
    pub async fn create_session(&self, user_id: i64, token_hash: &str) -> sqlx::Result<()> {
        sqlx::query("INSERT INTO sessions (token_hash, user_id) VALUES ($1, $2)")
            .bind(token_hash)
            .bind(user_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Sessions last 30 days from sign-in.
    pub async fn user_by_session(&self, token_hash: &str) -> sqlx::Result<Option<User>> {
        sqlx::query_as(
            "SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id
             WHERE s.token_hash = $1 AND s.created_at > now() - INTERVAL '30 days'
               AND u.suspended_at IS NULL",
        )
        .bind(token_hash)
        .fetch_optional(&self.pool)
        .await
    }

    pub async fn delete_session(&self, token_hash: &str) -> sqlx::Result<()> {
        sqlx::query("DELETE FROM sessions WHERE token_hash = $1")
            .bind(token_hash)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Other live sessions of the user, besides `keep`.
    pub async fn count_other_sessions(&self, user_id: i64, keep: &str) -> sqlx::Result<i64> {
        sqlx::query_scalar(
            "SELECT count(*) FROM sessions
             WHERE user_id = $1 AND token_hash <> $2 AND created_at > now() - INTERVAL '30 days'",
        )
        .bind(user_id)
        .bind(keep)
        .fetch_one(&self.pool)
        .await
    }

    /// Signs out every other device (their push subscriptions go with them).
    pub async fn delete_other_sessions(&self, user_id: i64, keep: &str) -> sqlx::Result<u64> {
        Ok(
            sqlx::query("DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2")
                .bind(user_id)
                .bind(keep)
                .execute(&self.pool)
                .await?
                .rows_affected(),
        )
    }

    pub async fn delete_expired_sessions(&self) -> sqlx::Result<u64> {
        Ok(
            sqlx::query("DELETE FROM sessions WHERE created_at <= now() - INTERVAL '30 days'")
                .execute(&self.pool)
                .await?
                .rows_affected(),
        )
    }
}
