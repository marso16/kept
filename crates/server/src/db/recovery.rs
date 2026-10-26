use super::Db;

impl Db {
    /// Replaces every recovery code the user had with these.
    pub async fn set_recovery_codes(&self, user_id: i64, hashes: &[String]) -> sqlx::Result<()> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("DELETE FROM recovery_codes WHERE user_id = $1")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "INSERT INTO recovery_codes (user_id, code_hash) SELECT $1, unnest($2::text[])",
        )
        .bind(user_id)
        .bind(hashes)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    }

    pub async fn recovery_codes_left(&self, user_id: i64) -> sqlx::Result<i64> {
        sqlx::query_scalar("SELECT count(*) FROM recovery_codes WHERE user_id = $1")
            .bind(user_id)
            .fetch_one(&self.pool)
            .await
    }

    /// Uses up a code; true if it was one of the user's unused codes.
    pub async fn take_recovery_code(&self, user_id: i64, hash: &str) -> sqlx::Result<bool> {
        Ok(
            sqlx::query("DELETE FROM recovery_codes WHERE user_id = $1 AND code_hash = $2")
                .bind(user_id)
                .bind(hash)
                .execute(&self.pool)
                .await?
                .rows_affected()
                == 1,
        )
    }

    /// Signs out every device, for when the account was taken back with a code.
    pub async fn delete_all_sessions(&self, user_id: i64) -> sqlx::Result<()> {
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id)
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
    async fn a_code_works_once_and_new_codes_replace_old(pool: PgPool) {
        let db = Db::from_pool(pool);
        let alice = test_user(&db, "alice").await;
        let bob = test_user(&db, "bob").await;
        db.set_recovery_codes(alice.id, &["a".into(), "b".into()])
            .await
            .unwrap();
        assert_eq!(db.recovery_codes_left(alice.id).await.unwrap(), 2);
        assert!(!db.take_recovery_code(bob.id, "a").await.unwrap());
        assert!(db.take_recovery_code(alice.id, "a").await.unwrap());
        assert!(!db.take_recovery_code(alice.id, "a").await.unwrap());
        assert_eq!(db.recovery_codes_left(alice.id).await.unwrap(), 1);

        db.set_recovery_codes(alice.id, &["c".into()])
            .await
            .unwrap();
        assert!(!db.take_recovery_code(alice.id, "b").await.unwrap());
        assert!(db.take_recovery_code(alice.id, "c").await.unwrap());
    }
}
