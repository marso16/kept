use proto::{ContactEntry, ContactList, Presence};

use super::Db;

const PAIR: &str = "LEAST(requester_id, addressee_id) = LEAST($1, $2)
    AND GREATEST(requester_id, addressee_id) = GREATEST($1, $2)";

#[derive(sqlx::FromRow)]
struct ContactListRow {
    requester_id: i64,
    status: String,
    blocked_by: Option<i64>,
    since: i64,
    other_id: i64,
    username: String,
    shares_presence: bool,
    last_seen: Option<i64>,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct ContactRow {
    pub requester_id: i64,
    pub addressee_id: i64,
    pub status: String,
    pub blocked_by: Option<i64>,
}

impl Db {
    pub async fn contact_between(&self, a: i64, b: i64) -> sqlx::Result<Option<ContactRow>> {
        sqlx::query_as(&format!(
            "SELECT requester_id, addressee_id, status, blocked_by FROM contacts WHERE {PAIR}"
        ))
        .bind(a)
        .bind(b)
        .fetch_optional(&self.pool)
        .await
    }

    pub async fn are_contacts(&self, a: i64, b: i64) -> sqlx::Result<bool> {
        Ok(self
            .contact_between(a, b)
            .await?
            .is_some_and(|row| row.status == "accepted"))
    }

    /// Creates or replaces the pair's row: `requester` asks `addressee` with `status`.
    pub async fn put_contact(
        &self,
        requester: i64,
        addressee: i64,
        status: &str,
        blocked_by: Option<i64>,
    ) -> sqlx::Result<()> {
        sqlx::query(
            "INSERT INTO contacts (requester_id, addressee_id, status, blocked_by)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (LEAST(requester_id, addressee_id), GREATEST(requester_id, addressee_id))
             DO UPDATE SET requester_id = $1, addressee_id = $2, status = $3,
                           blocked_by = $4, updated_at = now()",
        )
        .bind(requester)
        .bind(addressee)
        .bind(status)
        .bind(blocked_by)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Changes the status, keeping who asked whom.
    pub async fn set_contact_status(&self, a: i64, b: i64, status: &str) -> sqlx::Result<()> {
        sqlx::query(&format!(
            "UPDATE contacts SET status = $3, blocked_by = NULL, updated_at = now() WHERE {PAIR}"
        ))
        .bind(a)
        .bind(b)
        .bind(status)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Accepted contacts who should hear when `user_id` comes or goes: only
    /// when both share presence.
    pub async fn presence_audience(&self, user_id: i64) -> sqlx::Result<Vec<i64>> {
        sqlx::query_scalar(
            "SELECT o.id
             FROM contacts c
             JOIN users me ON me.id = $1
             JOIN users o ON o.id = CASE WHEN c.requester_id = $1
                                         THEN c.addressee_id ELSE c.requester_id END
             WHERE (c.requester_id = $1 OR c.addressee_id = $1)
               AND c.status = 'accepted' AND me.show_presence AND o.show_presence",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await
    }

    pub async fn contact_ids(&self, user_id: i64) -> sqlx::Result<Vec<i64>> {
        sqlx::query_scalar(
            "SELECT CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END
             FROM contacts
             WHERE (requester_id = $1 OR addressee_id = $1) AND status = 'accepted'",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await
    }

    pub async fn delete_contact(&self, a: i64, b: i64) -> sqlx::Result<()> {
        sqlx::query(&format!("DELETE FROM contacts WHERE {PAIR}"))
            .bind(a)
            .bind(b)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Everything `user_id` should see. Rows that would reveal someone else's
    /// private choice (that they declined or blocked this user) are hidden or
    /// shown as still pending.
    ///
    /// Accepted contacts carry presence when both sides share it; `is_online`
    /// answers from the live connections.
    pub async fn contact_list(
        &self,
        user_id: i64,
        is_online: impl Fn(i64) -> bool,
    ) -> sqlx::Result<ContactList> {
        let rows: Vec<ContactListRow> = sqlx::query_as(
            "SELECT c.requester_id, c.status, c.blocked_by,
                    (extract(epoch FROM c.updated_at) * 1000)::BIGINT AS since,
                    u.id AS other_id, u.username,
                    (u.show_presence AND me.show_presence) AS shares_presence,
                    (extract(epoch FROM u.last_seen_at) * 1000)::BIGINT AS last_seen
             FROM contacts c
             JOIN users me ON me.id = $1
             JOIN users u ON u.id = CASE WHEN c.requester_id = $1
                                         THEN c.addressee_id ELSE c.requester_id END
             WHERE c.requester_id = $1 OR c.addressee_id = $1
             ORDER BY lower(u.username)",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?;

        let mut list = ContactList::default();
        for row in rows {
            let mut entry = ContactEntry {
                username: row.username,
                since: row.since,
                presence: None,
            };
            let asked = row.requester_id == user_id;
            let (status, blocked_by) = (row.status.as_str(), row.blocked_by);
            match status {
                "accepted" => {
                    if row.shares_presence {
                        let online = is_online(row.other_id);
                        entry.presence = Some(Presence {
                            online,
                            last_seen: if online { None } else { row.last_seen },
                        });
                    }
                    list.contacts.push(entry)
                }
                "pending" | "declined" if asked => list.outgoing.push(entry),
                "pending" => list.incoming.push(entry),
                "blocked" if blocked_by == Some(user_id) => list.blocked.push(entry),
                _ => {}
            }
        }
        Ok(list)
    }
}

#[cfg(test)]
mod tests {
    use sqlx::PgPool;

    use super::super::test_user as user;
    use super::*;

    fn names(entries: &[ContactEntry]) -> Vec<&str> {
        entries.iter().map(|e| e.username.as_str()).collect()
    }

    #[sqlx::test]
    async fn one_row_per_pair_whoever_asked(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b) = (user(&db, "a1").await, user(&db, "b1").await);
        db.put_contact(a.id, b.id, "pending", None).await.unwrap();
        db.put_contact(b.id, a.id, "accepted", None).await.unwrap();

        let row = db.contact_between(a.id, b.id).await.unwrap().unwrap();
        assert_eq!((row.requester_id, row.status.as_str()), (b.id, "accepted"));
        assert!(db.are_contacts(b.id, a.id).await.unwrap());
    }

    #[sqlx::test]
    async fn declines_and_blocks_stay_private(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b, c) = (
            user(&db, "a1").await,
            user(&db, "b1").await,
            user(&db, "c1").await,
        );
        db.put_contact(a.id, b.id, "declined", None).await.unwrap();
        db.put_contact(a.id, c.id, "blocked", Some(c.id))
            .await
            .unwrap();

        let for_a = db.contact_list(a.id, |_| false).await.unwrap();
        assert_eq!(names(&for_a.outgoing), ["b1"]);
        assert!(for_a.blocked.is_empty() && for_a.contacts.is_empty());

        let for_b = db.contact_list(b.id, |_| false).await.unwrap();
        assert!(for_b.incoming.is_empty());
        let for_c = db.contact_list(c.id, |_| false).await.unwrap();
        assert_eq!(names(&for_c.blocked), ["a1"]);
    }
}
