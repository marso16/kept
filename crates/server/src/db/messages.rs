use proto::{Message, ReplyPreview};

use super::{Db, User};

/// Columns for a message `m`, its sender `s` and the quoted message `q` (sent
/// by `qs`). Times are Unix milliseconds, the wire format. Deleted messages
/// come back with an empty body.
pub(super) const MESSAGE_COLUMNS: &str = "
    m.id, m.conversation_id, s.username AS sender,
    CASE WHEN m.deleted_at IS NULL THEN m.body ELSE '' END AS body,
    (extract(epoch FROM m.sent_at) * 1000)::BIGINT AS sent_at,
    (extract(epoch FROM m.edited_at) * 1000)::BIGINT AS edited_at,
    m.deleted_at IS NOT NULL AS deleted,
    q.id AS reply_id, qs.username AS reply_from,
    CASE WHEN q.deleted_at IS NOT NULL THEN ''
         -- Sealed text only opens whole; the device shortens it.
         WHEN q.body LIKE 'kx1:%' THEN q.body
         ELSE left(q.body, 160) END AS reply_body,
    q.deleted_at IS NOT NULL AS reply_deleted,
    (extract(epoch FROM m.fade_at) * 1000)::BIGINT AS fade_at,
    m.kept_at IS NOT NULL AS kept, ks.username AS kept_by,
    m.pinned_at IS NOT NULL AS pinned, ps.username AS pinned_by";

pub(super) const MESSAGE_JOINS: &str = "
    JOIN users s ON s.id = m.sender_id
    LEFT JOIN messages q ON q.id = m.reply_to
    LEFT JOIN users qs ON qs.id = q.sender_id
    LEFT JOIN users ks ON ks.id = m.kept_by
    LEFT JOIN users ps ON ps.id = m.pinned_by";

#[derive(sqlx::FromRow)]
pub(super) struct MessageRow {
    id: i64,
    conversation_id: i64,
    sender: String,
    body: String,
    sent_at: i64,
    edited_at: Option<i64>,
    deleted: bool,
    reply_id: Option<i64>,
    reply_from: Option<String>,
    reply_body: Option<String>,
    reply_deleted: Option<bool>,
    fade_at: Option<i64>,
    kept: bool,
    kept_by: Option<String>,
    pinned: bool,
    pinned_by: Option<String>,
}

impl From<MessageRow> for Message {
    fn from(row: MessageRow) -> Self {
        let reply_to = match (row.reply_id, row.reply_from) {
            (Some(id), Some(from)) => Some(ReplyPreview {
                id,
                from,
                body: row.reply_body.unwrap_or_default(),
                deleted: row.reply_deleted.unwrap_or(false),
            }),
            _ => None,
        };
        Message {
            id: row.id,
            conversation_id: row.conversation_id,
            from: row.sender,
            body: row.body,
            sent_at: row.sent_at,
            reply_to,
            edited_at: row.edited_at,
            deleted: row.deleted,
            attachments: Vec::new(),
            reactions: Vec::new(),
            fade_at: row.fade_at,
            kept: row.kept,
            kept_by: row.kept_by,
            pinned: row.pinned,
            pinned_by: row.pinned_by,
            poll: None,
            location: None,
            client_key: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaKind {
    Photos,
    Files,
    Voice,
    Links,
}

/// Where a message lives and who wrote it, for permission checks.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct MessageMeta {
    pub conversation_id: i64,
    pub sender_id: i64,
    pub sent_at: i64,
    pub deleted: bool,
}

impl Db {
    /// Stores a message and claims the given uploads for it. Returns None (and
    /// stores nothing) unless every upload is the sender's own, unsent, and in
    /// this conversation.
    pub async fn insert_message(
        &self,
        conversation_id: i64,
        sender: &User,
        body: &str,
        reply_to: Option<i64>,
        attachments: &[i64],
    ) -> sqlx::Result<Option<Message>> {
        self.insert_message_keyed(conversation_id, sender, body, reply_to, attachments, None)
            .await
    }

    /// Like `insert_message`, remembering the sending device's key for it.
    /// A key already used by this sender is a unique violation.
    pub async fn insert_message_keyed(
        &self,
        conversation_id: i64,
        sender: &User,
        body: &str,
        reply_to: Option<i64>,
        attachments: &[i64],
        client_key: Option<&str>,
    ) -> sqlx::Result<Option<Message>> {
        let mut tx = self.pool.begin().await?;
        // The chat's fade setting at this moment decides when the message fades.
        let id: i64 = sqlx::query_scalar(
            "INSERT INTO messages (conversation_id, sender_id, body, reply_to, fade_at, client_key)
             SELECT $1, $2, $3, $4, now() + make_interval(secs => c.fade_after_secs::DOUBLE PRECISION), $5
             FROM conversations c WHERE c.id = $1
             RETURNING id",
        )
        .bind(conversation_id)
        .bind(sender.id)
        .bind(body)
        .bind(reply_to)
        .bind(client_key)
        .fetch_one(&mut *tx)
        .await?;
        if !attachments.is_empty() {
            let claimed = sqlx::query(
                "UPDATE attachments SET message_id = $1
                 WHERE id = ANY($2) AND conversation_id = $3 AND uploader_id = $4
                   AND message_id IS NULL",
            )
            .bind(id)
            .bind(attachments)
            .bind(conversation_id)
            .bind(sender.id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
            if claimed as usize != attachments.len() {
                tx.rollback().await?;
                return Ok(None);
            }
        }
        tx.commit().await?;
        self.message(id).await
    }

    /// The message this sender already stored with this key, if any.
    pub async fn message_by_client_key(
        &self,
        sender_id: i64,
        client_key: &str,
    ) -> sqlx::Result<Option<Message>> {
        let id: Option<i64> =
            sqlx::query_scalar("SELECT id FROM messages WHERE sender_id = $1 AND client_key = $2")
                .bind(sender_id)
                .bind(client_key)
                .fetch_optional(&self.pool)
                .await?;
        match id {
            Some(id) => self.message(id).await,
            None => Ok(None),
        }
    }

    pub async fn message(&self, id: i64) -> sqlx::Result<Option<Message>> {
        let row: Option<MessageRow> = sqlx::query_as(&format!(
            "SELECT {MESSAGE_COLUMNS} FROM messages m {MESSAGE_JOINS} WHERE m.id = $1"
        ))
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        let Some(row) = row else {
            return Ok(None);
        };
        let mut messages = [Message::from(row)];
        self.decorate(&mut messages).await?;
        let [message] = messages;
        Ok(Some(message))
    }

    pub async fn message_meta(&self, id: i64) -> sqlx::Result<Option<MessageMeta>> {
        sqlx::query_as(
            "SELECT conversation_id, sender_id,
                    (extract(epoch FROM sent_at) * 1000)::BIGINT AS sent_at,
                    deleted_at IS NOT NULL AS deleted
             FROM messages WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
    }

    pub async fn edit_message(&self, id: i64, body: &str) -> sqlx::Result<()> {
        sqlx::query("UPDATE messages SET body = $2, edited_at = now() WHERE id = $1")
            .bind(id)
            .bind(body)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// The text is erased, not just hidden; it leaves the Kept shelf and the
    /// pins, and takes its reactions, mentions and poll with it.
    pub async fn delete_message(&self, id: i64) -> sqlx::Result<()> {
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "UPDATE messages SET body = '', deleted_at = now(), kept_at = NULL, kept_by = NULL,
                    pinned_at = NULL, pinned_by = NULL
             WHERE id = $1",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
        for table in [
            "message_reactions",
            "message_mentions",
            "polls",
            "message_locations",
        ] {
            sqlx::query(&format!("DELETE FROM {table} WHERE message_id = $1"))
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await
    }

    /// Pins (`by` set) or unpins a message.
    pub async fn set_pinned(&self, id: i64, by: Option<i64>) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE messages
             SET pinned_at = CASE WHEN $2::BIGINT IS NULL THEN NULL ELSE now() END, pinned_by = $2
             WHERE id = $1",
        )
        .bind(id)
        .bind(by)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn pin_count(&self, conversation_id: i64) -> sqlx::Result<i64> {
        sqlx::query_scalar(
            "SELECT count(*) FROM messages WHERE conversation_id = $1 AND pinned_at IS NOT NULL",
        )
        .bind(conversation_id)
        .fetch_one(&self.pool)
        .await
    }

    /// Replaces who a message mentions.
    pub async fn set_mentions(&self, message_id: i64, users: &[i64]) -> sqlx::Result<()> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("DELETE FROM message_mentions WHERE message_id = $1")
            .bind(message_id)
            .execute(&mut *tx)
            .await?;
        if !users.is_empty() {
            sqlx::query(
                "INSERT INTO message_mentions (message_id, user_id)
                 SELECT $1, unnest($2::BIGINT[]) ON CONFLICT DO NOTHING",
            )
            .bind(message_id)
            .bind(users)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await
    }

    pub async fn is_group(&self, conversation_id: i64) -> sqlx::Result<bool> {
        let kind: Option<String> =
            sqlx::query_scalar("SELECT kind FROM conversations WHERE id = $1")
                .bind(conversation_id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(kind.as_deref() == Some("group"))
    }

    /// Ids and names of a conversation's members.
    pub async fn member_names(&self, conversation_id: i64) -> sqlx::Result<Vec<(i64, String)>> {
        sqlx::query_as(
            "SELECT u.id, u.username FROM conversation_members cm JOIN users u ON u.id = cm.user_id
             WHERE cm.conversation_id = $1",
        )
        .bind(conversation_id)
        .fetch_all(&self.pool)
        .await
    }

    /// Messages carrying one kind of media, newest first, below `before`.
    pub async fn media(
        &self,
        conversation_id: i64,
        kind: MediaKind,
        before: Option<i64>,
        limit: u32,
    ) -> sqlx::Result<Vec<Message>> {
        let filter = match kind {
            MediaKind::Photos => {
                "EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.has_thumb)"
            }
            MediaKind::Files => {
                "EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id
                         AND NOT a.has_thumb AND a.duration_ms IS NULL)"
            }
            MediaKind::Voice => {
                "EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id
                         AND a.duration_ms IS NOT NULL)"
            }
            MediaKind::Links => "m.body ~* 'https?://'",
        };
        let rows: Vec<MessageRow> = sqlx::query_as(&format!(
            "SELECT {MESSAGE_COLUMNS} FROM messages m {MESSAGE_JOINS}
             WHERE m.conversation_id = $1 AND m.id < $2 AND m.deleted_at IS NULL AND {filter}
             ORDER BY m.id DESC
             LIMIT $3"
        ))
        .bind(conversation_id)
        .bind(before.unwrap_or(i64::MAX))
        .bind(i64::from(limit))
        .fetch_all(&self.pool)
        .await?;
        let mut messages: Vec<Message> = rows.into_iter().map(Message::from).collect();
        self.decorate(&mut messages).await?;
        Ok(messages)
    }

    /// Messages in a conversation with id below `before`, oldest first.
    pub async fn history(
        &self,
        conversation_id: i64,
        before: Option<i64>,
        limit: u32,
    ) -> sqlx::Result<Vec<Message>> {
        let rows: Vec<MessageRow> = sqlx::query_as(&format!(
            "SELECT {MESSAGE_COLUMNS} FROM messages m {MESSAGE_JOINS}
             WHERE m.conversation_id = $1 AND m.id < $2
             ORDER BY m.id DESC
             LIMIT $3"
        ))
        .bind(conversation_id)
        .bind(before.unwrap_or(i64::MAX))
        .bind(i64::from(limit))
        .fetch_all(&self.pool)
        .await?;
        let mut messages: Vec<Message> = rows.into_iter().rev().map(Message::from).collect();
        self.decorate(&mut messages).await?;
        Ok(messages)
    }

    /// Moves `user_id`'s read mark forward to `up_to` (clamped to a real
    /// message). Returns the new mark if it moved.
    pub async fn mark_read(
        &self,
        conversation_id: i64,
        user_id: i64,
        up_to: i64,
    ) -> sqlx::Result<Option<i64>> {
        sqlx::query_scalar(
            "UPDATE conversation_members cm
             SET last_read_id = target.id
             FROM (SELECT MAX(id) AS id FROM messages
                   WHERE conversation_id = $1 AND id <= $3) AS target
             WHERE cm.conversation_id = $1 AND cm.user_id = $2
               AND target.id IS NOT NULL AND cm.last_read_id < target.id
             RETURNING cm.last_read_id",
        )
        .bind(conversation_id)
        .bind(user_id)
        .bind(up_to)
        .fetch_optional(&self.pool)
        .await
    }
}

#[cfg(test)]
mod tests {
    use sqlx::PgPool;

    use super::super::test_user as user;
    use super::*;

    #[sqlx::test]
    async fn a_client_key_is_stored_once_per_sender(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b) = (user(&db, "a1").await, user(&db, "b1").await);
        let ab = db.direct_conversation(a.id, b.id).await.unwrap();
        let first = db
            .insert_message_keyed(ab, &a, "hi", None, &[], Some("k1"))
            .await
            .unwrap()
            .unwrap();
        let again = db
            .insert_message_keyed(ab, &a, "hi", None, &[], Some("k1"))
            .await;
        assert!(matches!(again, Err(sqlx::Error::Database(e)) if e.is_unique_violation()));
        let found = db.message_by_client_key(a.id, "k1").await.unwrap().unwrap();
        assert_eq!(found.id, first.id);
        // Keys belong to their sender; no key at all never clashes.
        db.insert_message_keyed(ab, &b, "hi", None, &[], Some("k1"))
            .await
            .unwrap()
            .unwrap();
        db.insert_message(ab, &a, "x", None, &[])
            .await
            .unwrap()
            .unwrap();
        db.insert_message(ab, &a, "y", None, &[])
            .await
            .unwrap()
            .unwrap();
        assert!(
            db.message_by_client_key(a.id, "k2")
                .await
                .unwrap()
                .is_none()
        );
    }

    #[sqlx::test]
    async fn history_pages_backwards_within_one_conversation(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b, c) = (
            user(&db, "a1").await,
            user(&db, "b1").await,
            user(&db, "c1").await,
        );
        let ab = db.direct_conversation(a.id, b.id).await.unwrap();
        let ac = db.direct_conversation(a.id, c.id).await.unwrap();
        for i in 0..5 {
            db.insert_message(ab, &a, &format!("ab{i}"), None, &[])
                .await
                .unwrap()
                .unwrap();
            db.insert_message(ac, &a, &format!("ac{i}"), None, &[])
                .await
                .unwrap()
                .unwrap();
        }
        let page = db.history(ab, None, 3).await.unwrap();
        let bodies: Vec<_> = page.iter().map(|m| m.body.as_str()).collect();
        assert_eq!(bodies, ["ab2", "ab3", "ab4"]);

        let older = db.history(ab, Some(page[0].id), 10).await.unwrap();
        let bodies: Vec<_> = older.iter().map(|m| m.body.as_str()).collect();
        assert_eq!(bodies, ["ab0", "ab1"]);
    }

    #[sqlx::test]
    async fn read_marks_only_move_forward_to_real_messages(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b) = (user(&db, "a1").await, user(&db, "b1").await);
        let conv = db.direct_conversation(a.id, b.id).await.unwrap();
        let m1 = db
            .insert_message(conv, &b, "1", None, &[])
            .await
            .unwrap()
            .unwrap();
        let m2 = db
            .insert_message(conv, &b, "2", None, &[])
            .await
            .unwrap()
            .unwrap();

        assert_eq!(
            db.mark_read(conv, a.id, i64::MAX).await.unwrap(),
            Some(m2.id)
        );
        assert_eq!(db.mark_read(conv, a.id, m1.id).await.unwrap(), None);
        let summary = db.conversations(&a, None).await.unwrap();
        assert_eq!(summary[0].unread, 0);
    }

    #[sqlx::test]
    async fn replies_edits_and_deletes(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b) = (user(&db, "a1").await, user(&db, "b1").await);
        let conv = db.direct_conversation(a.id, b.id).await.unwrap();
        let original = db
            .insert_message(conv, &a, "question?", None, &[])
            .await
            .unwrap()
            .unwrap();
        let reply = db
            .insert_message(conv, &b, "answer", Some(original.id), &[])
            .await
            .unwrap()
            .unwrap();
        let quoted = reply.reply_to.clone().unwrap();
        assert_eq!(
            (quoted.from.as_str(), quoted.body.as_str()),
            ("a1", "question?")
        );

        db.edit_message(original.id, "better question?")
            .await
            .unwrap();
        assert!(
            db.message(original.id)
                .await
                .unwrap()
                .unwrap()
                .edited_at
                .is_some()
        );

        db.delete_message(original.id).await.unwrap();
        let gone = db.message(original.id).await.unwrap().unwrap();
        assert!(gone.deleted && gone.body.is_empty());
        let reply = db.message(reply.id).await.unwrap().unwrap();
        assert!(reply.reply_to.unwrap().deleted);
    }
}
