use proto::{Conversation, Message};

use super::{Db, User};

/// `sent_at` is returned as Unix milliseconds, the wire format.
const MESSAGE_SELECT: &str = "
SELECT m.id, s.username AS sender, r.username AS recipient, m.body,
       (extract(epoch FROM m.sent_at) * 1000)::BIGINT AS sent_at
FROM messages m
JOIN users s ON s.id = m.sender_id
JOIN users r ON r.id = m.recipient_id";

#[derive(sqlx::FromRow)]
struct MessageRow {
    id: i64,
    sender: String,
    recipient: String,
    body: String,
    sent_at: i64,
}

impl From<MessageRow> for Message {
    fn from(row: MessageRow) -> Self {
        Message {
            id: row.id,
            from: row.sender,
            to: row.recipient,
            body: row.body,
            sent_at: row.sent_at,
        }
    }
}

impl Db {
    pub async fn insert_message(
        &self,
        sender: &User,
        recipient: &User,
        body: &str,
    ) -> sqlx::Result<Message> {
        let (id, sent_at): (i64, i64) = sqlx::query_as(
            "INSERT INTO messages (sender_id, recipient_id, body) VALUES ($1, $2, $3)
             RETURNING id, (extract(epoch FROM sent_at) * 1000)::BIGINT",
        )
        .bind(sender.id)
        .bind(recipient.id)
        .bind(body)
        .fetch_one(&self.pool)
        .await?;
        Ok(Message {
            id,
            from: sender.username.clone(),
            to: recipient.username.clone(),
            body: body.to_owned(),
            sent_at,
        })
    }

    /// Messages between `a` and `b` with id below `before`, oldest first.
    pub async fn history(
        &self,
        a: i64,
        b: i64,
        before: Option<i64>,
        limit: u32,
    ) -> sqlx::Result<Vec<Message>> {
        let sql = format!(
            "{MESSAGE_SELECT}
             WHERE ((m.sender_id = $1 AND m.recipient_id = $2) OR (m.sender_id = $2 AND m.recipient_id = $1))
               AND m.id < $3
             ORDER BY m.id DESC
             LIMIT $4"
        );
        let rows: Vec<MessageRow> = sqlx::query_as(&sql)
            .bind(a)
            .bind(b)
            .bind(before.unwrap_or(i64::MAX))
            .bind(i64::from(limit))
            .fetch_all(&self.pool)
            .await?;
        Ok(rows.into_iter().rev().map(Message::from).collect())
    }

    /// One entry per peer the user has exchanged messages with, most recent first.
    pub async fn conversations(&self, user: &User) -> sqlx::Result<Vec<Conversation>> {
        let sql = format!(
            "{MESSAGE_SELECT}
             WHERE m.id IN (
                 SELECT MAX(id) FROM messages
                 WHERE sender_id = $1 OR recipient_id = $1
                 GROUP BY CASE WHEN sender_id = $1 THEN recipient_id ELSE sender_id END
             )
             ORDER BY m.id DESC"
        );
        let rows: Vec<MessageRow> = sqlx::query_as(&sql)
            .bind(user.id)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows
            .into_iter()
            .map(|row| {
                let m = Message::from(row);
                let peer = if m.from == user.username {
                    m.to.clone()
                } else {
                    m.from.clone()
                };
                Conversation {
                    peer,
                    last_message: m,
                }
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use sqlx::PgPool;

    use super::super::test_user as user;
    use super::*;

    #[sqlx::test]
    async fn history_pages_backwards_and_excludes_other_pairs(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b, c) = (
            user(&db, "a1").await,
            user(&db, "b1").await,
            user(&db, "c1").await,
        );
        for i in 0..5 {
            db.insert_message(&a, &b, &format!("ab{i}")).await.unwrap();
            db.insert_message(&a, &c, &format!("ac{i}")).await.unwrap();
        }
        let page = db.history(b.id, a.id, None, 3).await.unwrap();
        let bodies: Vec<_> = page.iter().map(|m| m.body.as_str()).collect();
        assert_eq!(bodies, ["ab2", "ab3", "ab4"]);

        let older = db.history(a.id, b.id, Some(page[0].id), 10).await.unwrap();
        let bodies: Vec<_> = older.iter().map(|m| m.body.as_str()).collect();
        assert_eq!(bodies, ["ab0", "ab1"]);
    }

    #[sqlx::test]
    async fn conversations_show_latest_message_per_peer(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b, c) = (
            user(&db, "a1").await,
            user(&db, "b1").await,
            user(&db, "c1").await,
        );
        db.insert_message(&a, &b, "1").await.unwrap();
        db.insert_message(&c, &a, "2").await.unwrap();
        db.insert_message(&b, &a, "3").await.unwrap();

        let convos = db.conversations(&a).await.unwrap();
        let summary: Vec<_> = convos
            .iter()
            .map(|c| (c.peer.as_str(), c.last_message.body.as_str()))
            .collect();
        assert_eq!(summary, [("b1", "3"), ("c1", "2")]);
    }
}
