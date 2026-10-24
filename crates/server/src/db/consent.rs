use proto::{Boundaries, InviteLink};

use super::{Db, User};

const INVITE_COLUMNS: &str = "code, uses, max_uses,
    (extract(epoch FROM expires_at) * 1000)::BIGINT AS expires_at,
    (extract(epoch FROM created_at) * 1000)::BIGINT AS created_at";

/// Still usable: not expired and not used up.
const USABLE: &str =
    "(expires_at IS NULL OR expires_at > now()) AND (max_uses IS NULL OR uses < max_uses)";

#[derive(sqlx::FromRow)]
struct InviteRow {
    code: String,
    uses: i32,
    max_uses: Option<i32>,
    expires_at: Option<i64>,
    created_at: i64,
}

impl From<InviteRow> for InviteLink {
    fn from(row: InviteRow) -> Self {
        Self {
            code: row.code,
            uses: row.uses,
            max_uses: row.max_uses,
            expires_at: row.expires_at,
            created_at: row.created_at,
        }
    }
}

impl Db {
    pub async fn create_invite(
        &self,
        owner_id: i64,
        code: &str,
        max_uses: Option<i32>,
        expires_in_hours: Option<i64>,
    ) -> sqlx::Result<InviteLink> {
        let row: InviteRow = sqlx::query_as(&format!(
            "INSERT INTO invites (owner_id, code, max_uses, expires_at)
             VALUES ($1, $2, $3, now() + make_interval(hours => $4::INT))
             RETURNING {INVITE_COLUMNS}"
        ))
        .bind(owner_id)
        .bind(code)
        .bind(max_uses)
        .bind(expires_in_hours.map(|h| h as i32))
        .fetch_one(&self.pool)
        .await?;
        Ok(row.into())
    }

    /// The owner's links that still work, newest first.
    pub async fn active_invites(&self, owner_id: i64) -> sqlx::Result<Vec<InviteLink>> {
        let rows: Vec<InviteRow> = sqlx::query_as(&format!(
            "SELECT {INVITE_COLUMNS} FROM invites
             WHERE owner_id = $1 AND {USABLE}
             ORDER BY created_at DESC"
        ))
        .bind(owner_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(Into::into).collect())
    }

    /// True when a link was removed.
    pub async fn revoke_invite(&self, owner_id: i64, code: &str) -> sqlx::Result<bool> {
        let done = sqlx::query("DELETE FROM invites WHERE owner_id = $1 AND code = $2")
            .bind(owner_id)
            .bind(code)
            .execute(&self.pool)
            .await?;
        Ok(done.rows_affected() > 0)
    }

    /// Owner of a usable extra link, without using it up.
    pub async fn extra_invite_owner(&self, code: &str) -> sqlx::Result<Option<User>> {
        sqlx::query_as(&format!(
            "SELECT u.id, u.username FROM invites i JOIN users u ON u.id = i.owner_id
             WHERE i.code = $1 AND {USABLE}"
        ))
        .bind(code)
        .fetch_optional(&self.pool)
        .await
    }

    /// Counts one use of an extra link. False when it ran out or expired in
    /// the meantime (or it is not an extra link, such as the permanent one).
    pub async fn use_invite(&self, code: &str) -> sqlx::Result<bool> {
        let done = sqlx::query(&format!(
            "UPDATE invites SET uses = uses + 1 WHERE code = $1 AND {USABLE}"
        ))
        .bind(code)
        .execute(&self.pool)
        .await?;
        Ok(done.rows_affected() > 0)
    }

    /// Links that can no longer be used, kept a week so their owner is not
    /// surprised, then deleted.
    pub async fn delete_dead_invites(&self) -> sqlx::Result<u64> {
        let done = sqlx::query(
            "DELETE FROM invites
             WHERE (expires_at IS NOT NULL AND expires_at < now() - interval '7 days')
                OR (max_uses IS NOT NULL AND uses >= max_uses
                    AND created_at < now() - interval '7 days')",
        )
        .execute(&self.pool)
        .await?;
        Ok(done.rows_affected())
    }

    pub async fn boundaries(&self, user_id: i64, contact_id: i64) -> sqlx::Result<Boundaries> {
        let row: Option<(bool, bool)> = sqlx::query_as(
            "SELECT allow_groups, allow_status FROM boundaries
             WHERE user_id = $1 AND contact_id = $2",
        )
        .bind(user_id)
        .bind(contact_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(
            row.map_or_else(Boundaries::default, |(groups, status)| Boundaries {
                groups,
                status,
            }),
        )
    }

    /// Stores what `user_id` allows `contact_id`; all allowed removes the row.
    pub async fn set_boundaries(
        &self,
        user_id: i64,
        contact_id: i64,
        b: Boundaries,
    ) -> sqlx::Result<()> {
        if b == Boundaries::default() {
            sqlx::query("DELETE FROM boundaries WHERE user_id = $1 AND contact_id = $2")
                .bind(user_id)
                .bind(contact_id)
                .execute(&self.pool)
                .await?;
            return Ok(());
        }
        sqlx::query(
            "INSERT INTO boundaries (user_id, contact_id, allow_groups, allow_status)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (user_id, contact_id)
             DO UPDATE SET allow_groups = $3, allow_status = $4",
        )
        .bind(user_id)
        .bind(contact_id)
        .bind(b.groups)
        .bind(b.status)
        .execute(&self.pool)
        .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use sqlx::PgPool;

    use super::super::test_user as user;
    use super::*;

    #[sqlx::test]
    async fn single_use_link_works_once(pool: PgPool) {
        let db = Db::from_pool(pool);
        let a = user(&db, "a1").await;
        db.create_invite(a.id, "once", Some(1), Some(24))
            .await
            .unwrap();

        assert_eq!(
            db.extra_invite_owner("once").await.unwrap().unwrap().id,
            a.id
        );
        assert!(db.use_invite("once").await.unwrap());
        assert!(!db.use_invite("once").await.unwrap());
        assert!(db.extra_invite_owner("once").await.unwrap().is_none());
        assert!(db.active_invites(a.id).await.unwrap().is_empty());
    }

    #[sqlx::test]
    async fn boundaries_default_to_allowed(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b) = (user(&db, "a1").await, user(&db, "b1").await);
        assert_eq!(
            db.boundaries(a.id, b.id).await.unwrap(),
            Boundaries::default()
        );

        let closed = Boundaries {
            groups: false,
            status: true,
        };
        db.set_boundaries(a.id, b.id, closed).await.unwrap();
        assert_eq!(db.boundaries(a.id, b.id).await.unwrap(), closed);
        // Only one direction.
        assert_eq!(
            db.boundaries(b.id, a.id).await.unwrap(),
            Boundaries::default()
        );
    }
}
