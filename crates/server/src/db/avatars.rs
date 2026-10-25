//! Profile pictures of people and groups.

use super::Db;

/// A stored picture and its version (Unix ms).
pub struct AvatarImage {
    pub jpeg: Vec<u8>,
    pub version: i64,
}

impl Db {
    /// Sets (or with None removes) a person's picture; returns the new version.
    pub async fn set_user_avatar(
        &self,
        user_id: i64,
        jpeg: Option<&[u8]>,
    ) -> sqlx::Result<Option<i64>> {
        sqlx::query_scalar(
            "UPDATE users SET avatar = $2,
                    avatar_at = CASE WHEN $2::BYTEA IS NULL THEN NULL ELSE now() END
             WHERE id = $1
             RETURNING (extract(epoch FROM avatar_at) * 1000)::BIGINT",
        )
        .bind(user_id)
        .bind(jpeg)
        .fetch_one(&self.pool)
        .await
    }

    pub async fn set_group_avatar(
        &self,
        conversation_id: i64,
        jpeg: Option<&[u8]>,
    ) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE conversations SET avatar = $2,
                    avatar_at = CASE WHEN $2::BYTEA IS NULL THEN NULL ELSE now() END
             WHERE id = $1 AND kind = 'group'",
        )
        .bind(conversation_id)
        .bind(jpeg)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn user_avatar(&self, user_id: i64) -> sqlx::Result<Option<AvatarImage>> {
        let row: Option<(Vec<u8>, i64)> = sqlx::query_as(
            "SELECT avatar, (extract(epoch FROM avatar_at) * 1000)::BIGINT FROM users
             WHERE id = $1 AND avatar IS NOT NULL",
        )
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|(jpeg, version)| AvatarImage { jpeg, version }))
    }

    pub async fn group_avatar(&self, conversation_id: i64) -> sqlx::Result<Option<AvatarImage>> {
        let row: Option<(Vec<u8>, i64)> = sqlx::query_as(
            "SELECT avatar, (extract(epoch FROM avatar_at) * 1000)::BIGINT FROM conversations
             WHERE id = $1 AND avatar IS NOT NULL",
        )
        .bind(conversation_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|(jpeg, version)| AvatarImage { jpeg, version }))
    }

    pub async fn avatar_version(&self, user_id: i64) -> sqlx::Result<Option<i64>> {
        sqlx::query_scalar(
            "SELECT (extract(epoch FROM avatar_at) * 1000)::BIGINT FROM users WHERE id = $1",
        )
        .bind(user_id)
        .fetch_one(&self.pool)
        .await
    }

    /// Who may see `owner`'s picture: themselves, their contacts, people they
    /// share a chat with, and someone they sent a contact request to.
    pub async fn can_see_avatar(&self, viewer: i64, owner: i64) -> sqlx::Result<bool> {
        sqlx::query_scalar(
            "SELECT $1 = $2
                 OR EXISTS (
                     SELECT 1 FROM contacts c
                     WHERE LEAST(c.requester_id, c.addressee_id) = LEAST($1::BIGINT, $2::BIGINT)
                       AND GREATEST(c.requester_id, c.addressee_id) = GREATEST($1::BIGINT, $2::BIGINT)
                       AND (c.status = 'accepted'
                            OR (c.status = 'pending' AND c.requester_id = $2)))
                 OR EXISTS (
                     SELECT 1 FROM conversation_members a
                     JOIN conversation_members b ON b.conversation_id = a.conversation_id
                     WHERE a.user_id = $1 AND b.user_id = $2)",
        )
        .bind(viewer)
        .bind(owner)
        .fetch_one(&self.pool)
        .await
    }
}

#[cfg(test)]
mod tests {
    use sqlx::PgPool;

    use super::super::test_user as user;
    use super::*;

    #[sqlx::test]
    async fn pictures_are_seen_by_contacts_and_chat_partners_only(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b, c, d) = (
            user(&db, "a1").await,
            user(&db, "b1").await,
            user(&db, "c1").await,
            user(&db, "d1").await,
        );
        assert!(
            db.set_user_avatar(a.id, Some(b"jpeg"))
                .await
                .unwrap()
                .is_some()
        );
        db.put_contact(a.id, b.id, "accepted", None).await.unwrap();
        db.create_group(c.id, "club", &[a.id]).await.unwrap();

        assert!(db.can_see_avatar(a.id, a.id).await.unwrap());
        assert!(db.can_see_avatar(b.id, a.id).await.unwrap());
        assert!(db.can_see_avatar(c.id, a.id).await.unwrap());
        assert!(!db.can_see_avatar(d.id, a.id).await.unwrap());

        assert_eq!(db.set_user_avatar(a.id, None).await.unwrap(), None);
        assert!(db.user_avatar(a.id).await.unwrap().is_none());
    }
}
