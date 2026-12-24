//! Keys for end-to-end encryption. The server keeps public keys, private
//! keys only locked by the devices, and chat keys locked for each member.

use super::Db;

/// (kdf, salt, public key, locked private key)
pub type AccountKeyRow = (String, Option<String>, Option<String>, Option<String>);

impl Db {
    /// A stable server secret, made by the migration.
    pub async fn server_secret(&self, name: &str) -> sqlx::Result<String> {
        sqlx::query_scalar("SELECT value FROM server_secrets WHERE name = $1")
            .bind(name)
            .fetch_one(&self.pool)
            .await
    }

    pub async fn account_keys(&self, user_id: i64) -> sqlx::Result<AccountKeyRow> {
        sqlx::query_as("SELECT kdf, kdf_salt, public_key, key_box FROM users WHERE id = $1")
            .bind(user_id)
            .fetch_one(&self.pool)
            .await
    }

    /// The account's kdf and salt by name (for signing in).
    pub async fn prelogin(&self, username: &str) -> sqlx::Result<Option<(String, Option<String>)>> {
        sqlx::query_as("SELECT kdf, kdf_salt FROM users WHERE lower(username) = lower($1)")
            .bind(username)
            .fetch_optional(&self.pool)
            .await
    }

    /// Gives an account its keys (and the new password secret); its recovery
    /// codes are replaced by `recovery` (code hash, locked private key).
    pub async fn set_account_keys(
        &self,
        user_id: i64,
        password_hash: &str,
        salt: &str,
        public_key: &str,
        key_box: &str,
        recovery: &[(String, String)],
    ) -> sqlx::Result<()> {
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "UPDATE users SET kdf = 'v1', password_hash = $2, kdf_salt = $3, public_key = $4,
                    key_box = $5
             WHERE id = $1",
        )
        .bind(user_id)
        .bind(password_hash)
        .bind(salt)
        .bind(public_key)
        .bind(key_box)
        .execute(&mut *tx)
        .await?;
        replace_recovery(&mut tx, user_id, recovery).await?;
        tx.commit().await
    }

    /// A new password for an account with keys: its secret and the private
    /// key locked again with it.
    pub async fn set_password_and_box(
        &self,
        user_id: i64,
        password_hash: &str,
        salt: &str,
        key_box: &str,
    ) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE users SET password_hash = $2, kdf_salt = $3, key_box = $4 WHERE id = $1",
        )
        .bind(user_id)
        .bind(password_hash)
        .bind(salt)
        .bind(key_box)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn set_recovery_keys(
        &self,
        user_id: i64,
        recovery: &[(String, String)],
    ) -> sqlx::Result<()> {
        let mut tx = self.pool.begin().await?;
        replace_recovery(&mut tx, user_id, recovery).await?;
        tx.commit().await
    }

    /// The private key locked with a recovery code, if the code is unused.
    pub async fn recovery_box(
        &self,
        user_id: i64,
        code_hash: &str,
    ) -> sqlx::Result<Option<String>> {
        Ok(sqlx::query_scalar::<_, Option<String>>(
            "SELECT key_box FROM recovery_codes WHERE user_id = $1 AND code_hash = $2",
        )
        .bind(user_id)
        .bind(code_hash)
        .fetch_optional(&self.pool)
        .await?
        .flatten())
    }

    /// Members of a chat and their public keys (None: no keys yet).
    pub async fn member_keys(
        &self,
        conversation_id: i64,
    ) -> sqlx::Result<Vec<(i64, String, Option<String>)>> {
        sqlx::query_as(
            "SELECT u.id, u.username, u.public_key FROM conversation_members cm
             JOIN users u ON u.id = cm.user_id
             WHERE cm.conversation_id = $1 ORDER BY u.username",
        )
        .bind(conversation_id)
        .fetch_all(&self.pool)
        .await
    }

    pub async fn newest_epoch(&self, conversation_id: i64) -> sqlx::Result<i32> {
        Ok(sqlx::query_scalar::<_, Option<i32>>(
            "SELECT max(epoch) FROM conversation_keys WHERE conversation_id = $1",
        )
        .bind(conversation_id)
        .fetch_one(&self.pool)
        .await?
        .unwrap_or(0))
    }

    pub async fn current_epoch(&self, conversation_id: i64) -> sqlx::Result<Option<i32>> {
        Ok(sqlx::query_scalar::<_, Option<i32>>(
            "SELECT key_epoch FROM conversations WHERE id = $1",
        )
        .bind(conversation_id)
        .fetch_optional(&self.pool)
        .await?
        .flatten())
    }

    /// My locked copies of a chat's keys, every epoch I was in.
    pub async fn my_conversation_keys(
        &self,
        conversation_id: i64,
        user_id: i64,
    ) -> sqlx::Result<Vec<(i32, String)>> {
        sqlx::query_as(
            "SELECT epoch, wrapped FROM conversation_keys
             WHERE conversation_id = $1 AND user_id = $2 ORDER BY epoch",
        )
        .bind(conversation_id)
        .bind(user_id)
        .fetch_all(&self.pool)
        .await
    }

    /// Stores a new key epoch, locked for exactly the current members, and
    /// makes it current. Err(reason) when someone else just made one, or the
    /// members are not the ones given.
    pub async fn add_conversation_key(
        &self,
        conversation_id: i64,
        epoch: i32,
        keys: &[(i64, String)],
    ) -> sqlx::Result<Result<(), &'static str>> {
        let mut tx = self.pool.begin().await?;
        // One new epoch at a time per chat.
        sqlx::query("SELECT id FROM conversations WHERE id = $1 FOR UPDATE")
            .bind(conversation_id)
            .execute(&mut *tx)
            .await?;
        let newest: Option<i32> = sqlx::query_scalar(
            "SELECT max(epoch) FROM conversation_keys WHERE conversation_id = $1",
        )
        .bind(conversation_id)
        .fetch_one(&mut *tx)
        .await?;
        if epoch != newest.unwrap_or(0) + 1 {
            return Ok(Err("someone just made new keys for this chat"));
        }
        let mut members: Vec<i64> = sqlx::query_scalar(
            "SELECT user_id FROM conversation_members WHERE conversation_id = $1",
        )
        .bind(conversation_id)
        .fetch_all(&mut *tx)
        .await?;
        let mut given: Vec<i64> = keys.iter().map(|(id, _)| *id).collect();
        members.sort_unstable();
        given.sort_unstable();
        given.dedup();
        if members != given || given.len() != keys.len() {
            return Ok(Err("the keys must be for exactly the chat's members"));
        }
        for (user_id, wrapped) in keys {
            sqlx::query(
                "INSERT INTO conversation_keys (conversation_id, epoch, user_id, wrapped)
                 VALUES ($1, $2, $3, $4)",
            )
            .bind(conversation_id)
            .bind(epoch)
            .bind(user_id)
            .bind(wrapped)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query("UPDATE conversations SET key_epoch = $2 WHERE id = $1")
            .bind(conversation_id)
            .bind(epoch)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(Ok(()))
    }

    /// Deletes every message that is not sealed (from before end-to-end
    /// encryption), with what hangs off them; returns their stored files.
    pub async fn purge_unsealed(&self) -> sqlx::Result<(u64, Vec<super::FileKeys>)> {
        let mut tx = self.pool.begin().await?;
        let files: Vec<(String, bool)> = sqlx::query_as(
            "SELECT a.object_key, a.has_thumb FROM attachments a
             LEFT JOIN messages m ON m.id = a.message_id
             WHERE a.message_id IS NULL OR m.body NOT LIKE 'kx1:%'",
        )
        .fetch_all(&mut *tx)
        .await?;
        sqlx::query(
            "DELETE FROM attachments a USING messages m
             WHERE a.message_id = m.id AND m.body NOT LIKE 'kx1:%'",
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM attachments WHERE message_id IS NULL")
            .execute(&mut *tx)
            .await?;
        // Replies to deleted messages keep pointing nowhere harmlessly.
        sqlx::query(
            "UPDATE messages SET reply_to = NULL
             WHERE reply_to IN (SELECT id FROM messages WHERE body NOT LIKE 'kx1:%')",
        )
        .execute(&mut *tx)
        .await?;
        let gone = sqlx::query("DELETE FROM messages WHERE body NOT LIKE 'kx1:%'")
            .execute(&mut *tx)
            .await?
            .rows_affected();
        sqlx::query("DELETE FROM scheduled_messages WHERE body NOT LIKE 'kx1:%'")
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok((
            gone,
            files
                .into_iter()
                .map(|(object_key, has_thumb)| super::FileKeys {
                    object_key,
                    has_thumb,
                })
                .collect(),
        ))
    }
}

async fn replace_recovery(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: i64,
    recovery: &[(String, String)],
) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM recovery_codes WHERE user_id = $1")
        .bind(user_id)
        .execute(&mut **tx)
        .await?;
    for (hash, key_box) in recovery {
        sqlx::query("INSERT INTO recovery_codes (user_id, code_hash, key_box) VALUES ($1, $2, $3)")
            .bind(user_id)
            .bind(hash)
            .bind(key_box)
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use sqlx::PgPool;

    use super::super::test_user as user;
    use super::*;

    #[sqlx::test]
    async fn chat_keys_need_every_member_and_reset_when_members_change(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b, c) = (
            user(&db, "a1").await,
            user(&db, "b1").await,
            user(&db, "c1").await,
        );
        let ab = db.direct_conversation(a.id, b.id).await.unwrap();
        assert_eq!(db.current_epoch(ab).await.unwrap(), None);

        let only_a = [(a.id, "wa".to_owned())];
        assert!(
            db.add_conversation_key(ab, 1, &only_a)
                .await
                .unwrap()
                .is_err()
        );
        let both = [(a.id, "wa".to_owned()), (b.id, "wb".to_owned())];
        assert!(
            db.add_conversation_key(ab, 2, &both)
                .await
                .unwrap()
                .is_err()
        );
        db.add_conversation_key(ab, 1, &both)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(db.current_epoch(ab).await.unwrap(), Some(1));
        assert_eq!(
            db.my_conversation_keys(ab, b.id).await.unwrap(),
            vec![(1, "wb".to_owned())]
        );
        // The same epoch twice (two devices at once): the second is told.
        assert!(
            db.add_conversation_key(ab, 1, &both)
                .await
                .unwrap()
                .is_err()
        );

        let g = db.create_group(a.id, "g", &[b.id]).await.unwrap();
        let ga = [(a.id, "x".to_owned()), (b.id, "y".to_owned())];
        db.add_conversation_key(g, 1, &ga).await.unwrap().unwrap();
        db.add_member(g, c.id).await.unwrap();
        assert_eq!(db.current_epoch(g).await.unwrap(), None);
        // c gets keys from the next epoch on, not the earlier ones.
        let gc = [
            (a.id, "x2".to_owned()),
            (b.id, "y2".to_owned()),
            (c.id, "z2".to_owned()),
        ];
        db.add_conversation_key(g, 2, &gc).await.unwrap().unwrap();
        assert_eq!(
            db.my_conversation_keys(g, c.id).await.unwrap(),
            vec![(2, "z2".to_owned())]
        );
    }

    #[sqlx::test]
    async fn keys_and_recovery_boxes(pool: PgPool) {
        let db = Db::from_pool(pool);
        let a = user(&db, "a1").await;
        assert_eq!(db.account_keys(a.id).await.unwrap().0, "legacy");
        db.set_account_keys(
            a.id,
            "h",
            "salt",
            "pub",
            "box",
            &[("c1".into(), "b1".into())],
        )
        .await
        .unwrap();
        let (kdf, salt, public, key_box) = db.account_keys(a.id).await.unwrap();
        assert_eq!(
            (
                kdf.as_str(),
                salt.as_deref(),
                public.as_deref(),
                key_box.as_deref()
            ),
            ("v1", Some("salt"), Some("pub"), Some("box"))
        );
        assert_eq!(
            db.recovery_box(a.id, "c1").await.unwrap().as_deref(),
            Some("b1")
        );
        assert_eq!(db.recovery_box(a.id, "nope").await.unwrap(), None);
        assert_eq!(db.prelogin("A1").await.unwrap().unwrap().0, "v1");
        assert!(db.prelogin("nobody").await.unwrap().is_none());
    }
}
