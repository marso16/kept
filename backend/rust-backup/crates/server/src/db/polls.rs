//! Polls and shared lists. Each is carried by a message; its items are poll
//! options or list entries.

use std::collections::HashMap;

use proto::{Message, Poll, PollItem, PollKind};

use super::{Db, User};

/// What permission checks and voting need to know about a poll.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct PollMeta {
    pub id: i64,
    pub message_id: i64,
    pub conversation_id: i64,
    /// Who sent the message carrying it.
    pub creator_id: i64,
    pub kind: String,
    pub multiple: bool,
    pub closed: bool,
    pub items: i64,
}

impl PollMeta {
    pub fn kind(&self) -> PollKind {
        if self.kind == "list" {
            PollKind::List
        } else {
            PollKind::Poll
        }
    }
}

fn kind_str(kind: PollKind) -> &'static str {
    match kind {
        PollKind::Poll => "poll",
        PollKind::List => "list",
    }
}

#[derive(sqlx::FromRow)]
struct ItemRow {
    poll_id: i64,
    id: i64,
    text: String,
    added_by: Option<String>,
    done_by: Option<String>,
}

const POLL_META: &str = "
    SELECT p.id, p.message_id, m.conversation_id, m.sender_id AS creator_id, p.kind, p.multiple,
           p.closed_at IS NOT NULL AS closed,
           (SELECT count(*) FROM poll_items i WHERE i.poll_id = p.id) AS items
    FROM polls p JOIN messages m ON m.id = p.message_id";

impl Db {
    pub(super) async fn fill_polls(&self, messages: &mut [Message]) -> sqlx::Result<()> {
        let ids: Vec<i64> = messages
            .iter()
            .filter(|m| !m.deleted)
            .map(|m| m.id)
            .collect();
        if ids.is_empty() {
            return Ok(());
        }
        let polls: Vec<(i64, i64, String, bool, bool)> = sqlx::query_as(
            "SELECT id, message_id, kind, multiple, closed_at IS NOT NULL FROM polls
             WHERE message_id = ANY($1)",
        )
        .bind(&ids)
        .fetch_all(&self.pool)
        .await?;
        if polls.is_empty() {
            return Ok(());
        }
        let poll_ids: Vec<i64> = polls.iter().map(|p| p.0).collect();
        let items: Vec<ItemRow> = sqlx::query_as(
            "SELECT i.poll_id, i.id, i.text, a.username AS added_by, d.username AS done_by
             FROM poll_items i
             LEFT JOIN users a ON a.id = i.added_by
             LEFT JOIN users d ON d.id = i.done_by
             WHERE i.poll_id = ANY($1)
             ORDER BY i.id",
        )
        .bind(&poll_ids)
        .fetch_all(&self.pool)
        .await?;
        let votes: Vec<(i64, String)> = sqlx::query_as(
            "SELECT v.item_id, u.username FROM poll_votes v
             JOIN users u ON u.id = v.user_id
             JOIN poll_items i ON i.id = v.item_id
             WHERE i.poll_id = ANY($1)
             ORDER BY v.created_at, u.username",
        )
        .bind(&poll_ids)
        .fetch_all(&self.pool)
        .await?;
        let mut votes_by_item: HashMap<i64, Vec<String>> = HashMap::new();
        for (item, user) in votes {
            votes_by_item.entry(item).or_default().push(user);
        }
        let mut items_by_poll: HashMap<i64, Vec<PollItem>> = HashMap::new();
        for row in items {
            items_by_poll
                .entry(row.poll_id)
                .or_default()
                .push(PollItem {
                    votes: votes_by_item.remove(&row.id).unwrap_or_default(),
                    id: row.id,
                    text: row.text,
                    added_by: row.added_by,
                    done_by: row.done_by,
                });
        }
        let mut by_message: HashMap<i64, Poll> = polls
            .into_iter()
            .map(|(id, message_id, kind, multiple, closed)| {
                let poll = Poll {
                    id,
                    kind: if kind == "list" {
                        PollKind::List
                    } else {
                        PollKind::Poll
                    },
                    multiple,
                    closed,
                    items: items_by_poll.remove(&id).unwrap_or_default(),
                };
                (message_id, poll)
            })
            .collect();
        for m in messages {
            m.poll = by_message.remove(&m.id);
        }
        Ok(())
    }

    /// Sends a message carrying a new poll or list, in one transaction.
    pub async fn insert_poll_message(
        &self,
        conversation_id: i64,
        sender: &User,
        question: &str,
        kind: PollKind,
        multiple: bool,
        items: &[String],
    ) -> sqlx::Result<Message> {
        let mut tx = self.pool.begin().await?;
        let id: i64 = sqlx::query_scalar(
            "INSERT INTO messages (conversation_id, sender_id, body, fade_at)
             SELECT $1, $2, $3, now() + make_interval(secs => c.fade_after_secs::DOUBLE PRECISION)
             FROM conversations c WHERE c.id = $1
             RETURNING id",
        )
        .bind(conversation_id)
        .bind(sender.id)
        .bind(question)
        .fetch_one(&mut *tx)
        .await?;
        let poll_id: i64 = sqlx::query_scalar(
            "INSERT INTO polls (message_id, kind, multiple) VALUES ($1, $2, $3) RETURNING id",
        )
        .bind(id)
        .bind(kind_str(kind))
        .bind(multiple)
        .fetch_one(&mut *tx)
        .await?;
        // One by one keeps the order they were given in (ids rise).
        for text in items {
            sqlx::query("INSERT INTO poll_items (poll_id, text, added_by) VALUES ($1, $2, $3)")
                .bind(poll_id)
                .bind(text)
                .bind(sender.id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(self
            .message(id)
            .await?
            .expect("the message was just inserted"))
    }

    pub async fn poll_meta(&self, poll_id: i64) -> sqlx::Result<Option<PollMeta>> {
        sqlx::query_as(&format!("{POLL_META} WHERE p.id = $1"))
            .bind(poll_id)
            .fetch_optional(&self.pool)
            .await
    }

    /// The poll an item belongs to, and who added the item.
    pub async fn poll_of_item(
        &self,
        item_id: i64,
    ) -> sqlx::Result<Option<(PollMeta, Option<i64>)>> {
        let found: Option<(i64, Option<i64>)> =
            sqlx::query_as("SELECT poll_id, added_by FROM poll_items WHERE id = $1")
                .bind(item_id)
                .fetch_optional(&self.pool)
                .await?;
        let Some((poll_id, added_by)) = found else {
            return Ok(None);
        };
        Ok(self.poll_meta(poll_id).await?.map(|meta| (meta, added_by)))
    }

    /// Replaces `user`'s votes in a poll. The items must belong to it.
    pub async fn set_votes(&self, poll_id: i64, user_id: i64, items: &[i64]) -> sqlx::Result<bool> {
        let mut tx = self.pool.begin().await?;
        let valid: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM poll_items WHERE poll_id = $1 AND id = ANY($2)",
        )
        .bind(poll_id)
        .bind(items)
        .fetch_one(&mut *tx)
        .await?;
        if valid as usize != items.len() {
            return Ok(false);
        }
        sqlx::query(
            "DELETE FROM poll_votes v USING poll_items i
             WHERE v.item_id = i.id AND i.poll_id = $1 AND v.user_id = $2",
        )
        .bind(poll_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query("INSERT INTO poll_votes (item_id, user_id) SELECT unnest($1::BIGINT[]), $2")
            .bind(items)
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(true)
    }

    pub async fn add_poll_item(&self, poll_id: i64, user_id: i64, text: &str) -> sqlx::Result<()> {
        sqlx::query("INSERT INTO poll_items (poll_id, text, added_by) VALUES ($1, $2, $3)")
            .bind(poll_id)
            .bind(text)
            .bind(user_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Ticks a list item off (`by` set) or back on.
    pub async fn set_item_done(&self, item_id: i64, by: Option<i64>) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE poll_items
             SET done_by = $2, done_at = CASE WHEN $2::BIGINT IS NULL THEN NULL ELSE now() END
             WHERE id = $1",
        )
        .bind(item_id)
        .bind(by)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn remove_poll_item(&self, item_id: i64) -> sqlx::Result<()> {
        sqlx::query("DELETE FROM poll_items WHERE id = $1")
            .bind(item_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn close_poll(&self, poll_id: i64) -> sqlx::Result<()> {
        sqlx::query("UPDATE polls SET closed_at = now() WHERE id = $1 AND closed_at IS NULL")
            .bind(poll_id)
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
    async fn polls_keep_their_order_and_votes_replace(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b) = (user(&db, "a1").await, user(&db, "b1").await);
        let conv = db.direct_conversation(a.id, b.id).await.unwrap();
        let items = ["Friday".to_string(), "Saturday".into(), "Sunday".into()];
        let m = db
            .insert_poll_message(conv, &a, "Dinner?", PollKind::Poll, false, &items)
            .await
            .unwrap();
        let poll = m.poll.unwrap();
        let texts: Vec<_> = poll.items.iter().map(|i| i.text.as_str()).collect();
        assert_eq!(texts, ["Friday", "Saturday", "Sunday"]);

        let (fri, sat) = (poll.items[0].id, poll.items[1].id);
        assert!(db.set_votes(poll.id, b.id, &[fri]).await.unwrap());
        assert!(db.set_votes(poll.id, b.id, &[sat]).await.unwrap());
        // An item from nowhere is refused, and nothing changes.
        assert!(!db.set_votes(poll.id, b.id, &[fri, 999_999]).await.unwrap());
        let poll = db.message(m.id).await.unwrap().unwrap().poll.unwrap();
        assert!(poll.items[0].votes.is_empty());
        assert_eq!(poll.items[1].votes, ["b1"]);

        // Deleting the message takes the poll with it.
        db.delete_message(m.id).await.unwrap();
        assert!(db.poll_meta(poll.id).await.unwrap().is_none());
    }
}
