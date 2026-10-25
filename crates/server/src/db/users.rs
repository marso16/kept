use super::{Db, User};

impl Db {
    /// Returns `None` if the username is already taken (case-insensitively).
    pub async fn create_user(
        &self,
        username: &str,
        password_hash: &str,
        discriminator: i16,
        invite_code: &str,
    ) -> sqlx::Result<Option<User>> {
        let result = sqlx::query_as(
            "INSERT INTO users (username, password_hash, discriminator, invite_code)
             VALUES ($1, $2, $3, $4) RETURNING id, username",
        )
        .bind(username)
        .bind(password_hash)
        .bind(discriminator)
        .bind(invite_code)
        .fetch_one(&self.pool)
        .await;
        match result {
            Ok(user) => Ok(Some(user)),
            Err(sqlx::Error::Database(e)) if e.is_unique_violation() => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub async fn user_with_password_hash(
        &self,
        username: &str,
    ) -> sqlx::Result<Option<(User, String)>> {
        let row: Option<(i64, String, String)> = sqlx::query_as(
            "SELECT id, username, password_hash FROM users WHERE lower(username) = lower($1)",
        )
        .bind(username)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|(id, username, hash)| (User { id, username }, hash)))
    }

    pub async fn user_by_id(&self, id: i64) -> sqlx::Result<Option<User>> {
        sqlx::query_as("SELECT id, username FROM users WHERE id = $1")
            .bind(id)
            .fetch_optional(&self.pool)
            .await
    }

    pub async fn user_by_name(&self, username: &str) -> sqlx::Result<Option<User>> {
        sqlx::query_as("SELECT id, username FROM users WHERE lower(username) = lower($1)")
            .bind(username)
            .fetch_optional(&self.pool)
            .await
    }

    pub async fn user_by_handle(
        &self,
        username: &str,
        discriminator: i16,
    ) -> sqlx::Result<Option<User>> {
        sqlx::query_as(
            "SELECT id, username FROM users WHERE lower(username) = lower($1) AND discriminator = $2",
        )
        .bind(username)
        .bind(discriminator)
        .fetch_optional(&self.pool)
        .await
    }

    pub async fn user_by_invite_code(&self, code: &str) -> sqlx::Result<Option<User>> {
        sqlx::query_as("SELECT id, username FROM users WHERE invite_code = $1")
            .bind(code)
            .fetch_optional(&self.pool)
            .await
    }

    /// (discriminator, invite_code, show_presence, show_read_receipts)
    pub async fn profile_fields(&self, user_id: i64) -> sqlx::Result<(i16, String, bool, bool)> {
        sqlx::query_as(
            "SELECT discriminator, invite_code, show_presence, show_read_receipts
             FROM users WHERE id = $1",
        )
        .bind(user_id)
        .fetch_one(&self.pool)
        .await
    }

    pub async fn set_discriminator(&self, user_id: i64, discriminator: i16) -> sqlx::Result<()> {
        sqlx::query("UPDATE users SET discriminator = $2 WHERE id = $1")
            .bind(user_id)
            .bind(discriminator)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn set_show_presence(&self, user_id: i64, show: bool) -> sqlx::Result<()> {
        sqlx::query("UPDATE users SET show_presence = $2 WHERE id = $1")
            .bind(user_id)
            .bind(show)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Records the moment a user's last connection closed. Returns it in Unix ms.
    pub async fn touch_last_seen(&self, user_id: i64) -> sqlx::Result<i64> {
        sqlx::query_scalar(
            "UPDATE users SET last_seen_at = now() WHERE id = $1
             RETURNING (extract(epoch FROM last_seen_at) * 1000)::BIGINT",
        )
        .bind(user_id)
        .fetch_one(&self.pool)
        .await
    }

    pub async fn password_hash(&self, user_id: i64) -> sqlx::Result<String> {
        sqlx::query_scalar("SELECT password_hash FROM users WHERE id = $1")
            .bind(user_id)
            .fetch_one(&self.pool)
            .await
    }

    pub async fn set_password(&self, user_id: i64, hash: &str) -> sqlx::Result<()> {
        sqlx::query("UPDATE users SET password_hash = $2 WHERE id = $1")
            .bind(user_id)
            .bind(hash)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn set_invite_code(&self, user_id: i64, code: &str) -> sqlx::Result<()> {
        sqlx::query("UPDATE users SET invite_code = $2 WHERE id = $1")
            .bind(user_id)
            .bind(code)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use sqlx::PgPool;

    use super::super::test_user;
    use super::*;

    #[sqlx::test]
    async fn usernames_are_unique_case_insensitively(pool: PgPool) {
        let db = Db::from_pool(pool);
        test_user(&db, "alice").await;
        assert!(
            db.create_user("Alice", "hash", 1, "other-code")
                .await
                .unwrap()
                .is_none()
        );
        let found = db.user_by_name("ALICE").await.unwrap().unwrap();
        assert_eq!(found.username, "alice");
    }

    #[sqlx::test]
    async fn handle_lookup_needs_the_exact_discriminator(pool: PgPool) {
        let db = Db::from_pool(pool);
        let alice = test_user(&db, "alice").await;
        let (disc, _, _, _) = db.profile_fields(alice.id).await.unwrap();
        assert!(db.user_by_handle("alice", disc).await.unwrap().is_some());
        assert!(db.user_by_handle("ALICE", disc).await.unwrap().is_some());
        let wrong = (disc + 1) % 10000;
        assert!(db.user_by_handle("alice", wrong).await.unwrap().is_none());
    }
}
