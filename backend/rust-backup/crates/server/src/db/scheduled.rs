//! Messages written now and sent later.

use proto::{ReplyPreview, ScheduledMessage};

use super::Db;

#[derive(sqlx::FromRow)]
struct ScheduledRow {
    id: i64,
    conversation_id: i64,
    body: String,
    send_at: i64,
    created_at: i64,
    reply_id: Option<i64>,
    reply_from: Option<String>,
    reply_body: Option<String>,
    reply_deleted: Option<bool>,
}

impl From<ScheduledRow> for ScheduledMessage {
    fn from(row: ScheduledRow) -> Self {
        let reply_to = match (row.reply_id, row.reply_from) {
            (Some(id), Some(from)) => Some(ReplyPreview {
                id,
                from,
                body: row.reply_body.unwrap_or_default(),
                deleted: row.reply_deleted.unwrap_or(false),
            }),
            _ => None,
        };
        ScheduledMessage {
            id: row.id,
            conversation_id: row.conversation_id,
            body: row.body,
            reply_to,
            send_at: row.send_at,
            created_at: row.created_at,
        }
    }
}

const SCHEDULED_SELECT: &str = "
    SELECT s.id, s.conversation_id, s.body,
           (extract(epoch FROM s.send_at) * 1000)::BIGINT AS send_at,
           (extract(epoch FROM s.created_at) * 1000)::BIGINT AS created_at,
           q.id AS reply_id, qs.username AS reply_from,
           CASE WHEN q.deleted_at IS NULL THEN left(q.body, 160) ELSE '' END AS reply_body,
           q.deleted_at IS NOT NULL AS reply_deleted
    FROM scheduled_messages s
    LEFT JOIN messages q ON q.id = s.reply_to
    LEFT JOIN users qs ON qs.id = q.sender_id";

/// A scheduled message whose time has come.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct DueMessage {
    pub id: i64,
    pub conversation_id: i64,
    pub sender_id: i64,
    pub body: String,
    pub reply_to: Option<i64>,
}

impl Db {
    pub async fn insert_scheduled(
        &self,
        conversation_id: i64,
        sender_id: i64,
        body: &str,
        reply_to: Option<i64>,
        send_at_ms: i64,
    ) -> sqlx::Result<i64> {
        sqlx::query_scalar(
            "INSERT INTO scheduled_messages (conversation_id, sender_id, body, reply_to, send_at)
             VALUES ($1, $2, $3, $4, to_timestamp($5::BIGINT / 1000.0))
             RETURNING id",
        )
        .bind(conversation_id)
        .bind(sender_id)
        .bind(body)
        .bind(reply_to)
        .bind(send_at_ms)
        .fetch_one(&self.pool)
        .await
    }

    /// `sender`'s waiting messages in a chat, soonest first.
    pub async fn scheduled_in(
        &self,
        sender_id: i64,
        conversation_id: i64,
    ) -> sqlx::Result<Vec<ScheduledMessage>> {
        let rows: Vec<ScheduledRow> = sqlx::query_as(&format!(
            "{SCHEDULED_SELECT} WHERE s.sender_id = $1 AND s.conversation_id = $2
             ORDER BY s.send_at, s.id"
        ))
        .bind(sender_id)
        .bind(conversation_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(ScheduledMessage::from).collect())
    }

    pub async fn scheduled_count(&self, sender_id: i64) -> sqlx::Result<i64> {
        sqlx::query_scalar("SELECT count(*) FROM scheduled_messages WHERE sender_id = $1")
            .bind(sender_id)
            .fetch_one(&self.pool)
            .await
    }

    /// Removes one of `sender`'s scheduled messages and returns it.
    pub async fn take_scheduled(
        &self,
        id: i64,
        sender_id: i64,
    ) -> sqlx::Result<Option<DueMessage>> {
        sqlx::query_as(
            "DELETE FROM scheduled_messages WHERE id = $1 AND sender_id = $2
             RETURNING id, conversation_id, sender_id, body, reply_to",
        )
        .bind(id)
        .bind(sender_id)
        .fetch_optional(&self.pool)
        .await
    }

    /// Moves one of `sender`'s scheduled messages; returns its chat if found.
    pub async fn reschedule(
        &self,
        id: i64,
        sender_id: i64,
        send_at_ms: i64,
    ) -> sqlx::Result<Option<i64>> {
        sqlx::query_scalar(
            "UPDATE scheduled_messages SET send_at = to_timestamp($3::BIGINT / 1000.0)
             WHERE id = $1 AND sender_id = $2
             RETURNING conversation_id",
        )
        .bind(id)
        .bind(sender_id)
        .bind(send_at_ms)
        .fetch_optional(&self.pool)
        .await
    }

    /// Removes and returns messages whose time has come, oldest first. Safe to
    /// run from several places at once: each message is taken only once.
    pub async fn take_due(&self, limit: i64) -> sqlx::Result<Vec<DueMessage>> {
        sqlx::query_as(
            "DELETE FROM scheduled_messages WHERE id IN (
                 SELECT id FROM scheduled_messages WHERE send_at <= now()
                 ORDER BY send_at LIMIT $1 FOR UPDATE SKIP LOCKED)
             RETURNING id, conversation_id, sender_id, body, reply_to",
        )
        .bind(limit)
        .fetch_all(&self.pool)
        .await
    }
}

#[cfg(test)]
mod tests {
    use sqlx::PgPool;

    use super::super::{now_millis, test_user as user};
    use super::*;

    #[sqlx::test]
    async fn only_due_messages_are_taken_and_only_once(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b) = (user(&db, "a1").await, user(&db, "b1").await);
        let conv = db.direct_conversation(a.id, b.id).await.unwrap();
        let now = now_millis();
        db.insert_scheduled(conv, a.id, "past", None, now - 1000)
            .await
            .unwrap();
        let later = db
            .insert_scheduled(conv, a.id, "later", None, now + 3_600_000)
            .await
            .unwrap();

        let due = db.take_due(10).await.unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].body, "past");
        assert!(db.take_due(10).await.unwrap().is_empty());

        let waiting = db.scheduled_in(a.id, conv).await.unwrap();
        assert_eq!(waiting.len(), 1);
        // Someone else cannot take or move it.
        assert!(db.take_scheduled(later, b.id).await.unwrap().is_none());
        assert!(db.reschedule(later, b.id, now).await.unwrap().is_none());
        assert_eq!(db.reschedule(later, a.id, now).await.unwrap(), Some(conv));
        assert_eq!(db.take_due(10).await.unwrap()[0].body, "later");
    }
}
