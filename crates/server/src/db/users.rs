use super::{Db, User};

impl Db {
    pub async fn create_user(
        &self,
        username: &str,
        password_hash: &str,
    ) -> sqlx::Result<Option<User>> {
        let result = sqlx::query_as(
            "INSERT INTO users (username, password_hash) VALUES ($1, $2) RETURNING id, username",
        )
        .bind(username)
        .bind(password_hash)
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

    pub async fn user_by_name(&self, username: &str) -> sqlx::Result<Option<User>> {
        sqlx::query_as("SELECT id, username FROM users WHERE lower(username) = lower($1)")
            .bind(username)
            .fetch_optional(&self.pool)
            .await
    }

    pub async fn list_usernames(&self) -> sqlx::Result<Vec<String>> {
        sqlx::query_scalar("SELECT username FROM users ORDER BY lower(username)")
            .fetch_all(&self.pool)
            .await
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
        assert!(db.create_user("Alice", "hash").await.unwrap().is_none());
        let found = db.user_by_name("ALICE").await.unwrap().unwrap();
        assert_eq!(found.username, "alice");
    }
}
