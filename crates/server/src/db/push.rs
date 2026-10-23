use super::Db;

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct PushTarget {
    pub user_id: i64,
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
}

impl Db {
    /// A browser re-subscribing (or a new user on the same browser) replaces
    /// the old entry for that endpoint. Tied to the device's session, so
    /// signing that device out also stops its notifications.
    pub async fn save_push(
        &self,
        user_id: i64,
        session_hash: &str,
        endpoint: &str,
        p256dh: &str,
        auth: &str,
    ) -> sqlx::Result<()> {
        sqlx::query(
            "INSERT INTO push_subscriptions (user_id, session_hash, endpoint, p256dh, auth)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (endpoint) DO UPDATE
             SET user_id = EXCLUDED.user_id, session_hash = EXCLUDED.session_hash,
                 p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, created_at = now()",
        )
        .bind(user_id)
        .bind(session_hash)
        .bind(endpoint)
        .bind(p256dh)
        .bind(auth)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn delete_push(&self, user_id: i64, endpoint: &str) -> sqlx::Result<()> {
        sqlx::query("DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2")
            .bind(user_id)
            .bind(endpoint)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn forget_push_endpoint(&self, endpoint: &str) -> sqlx::Result<()> {
        sqlx::query("DELETE FROM push_subscriptions WHERE endpoint = $1")
            .bind(endpoint)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn push_targets(&self, user_ids: &[i64]) -> sqlx::Result<Vec<PushTarget>> {
        sqlx::query_as(
            "SELECT user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ANY($1)",
        )
        .bind(user_ids)
        .fetch_all(&self.pool)
        .await
    }

    pub async fn conversation_title(&self, id: i64) -> sqlx::Result<Option<String>> {
        sqlx::query_scalar("SELECT title FROM conversations WHERE id = $1")
            .bind(id)
            .fetch_optional(&self.pool)
            .await
            .map(Option::flatten)
    }
}
