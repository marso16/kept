use proto::Message;

use super::messages::{MESSAGE_COLUMNS, MESSAGE_JOINS, MessageRow};
use super::{Db, FileKeys};

/// Messages removed by one fading pass, and the files to delete with them.
#[derive(Debug, Default)]
pub struct Faded {
    /// (conversation id, message id)
    pub messages: Vec<(i64, i64)>,
    pub files: Vec<FileKeys>,
}

impl Db {
    pub async fn set_fade(
        &self,
        conversation_id: i64,
        seconds: Option<i32>,
        set_by: i64,
    ) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE conversations
             SET fade_after_secs = $2, fade_set_by = CASE WHEN $2 IS NULL THEN NULL ELSE $3 END
             WHERE id = $1",
        )
        .bind(conversation_id)
        .bind(seconds)
        .bind(set_by)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Puts a message on the Kept shelf (`by` is who kept it) or takes it off.
    pub async fn set_kept(&self, id: i64, by: Option<i64>) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE messages
             SET kept_by = $2, kept_at = CASE WHEN $2 IS NULL THEN NULL ELSE now() END
             WHERE id = $1",
        )
        .bind(id)
        .bind(by)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// The chat's Kept shelf, most recently kept first.
    pub async fn kept_messages(&self, conversation_id: i64) -> sqlx::Result<Vec<Message>> {
        let rows: Vec<MessageRow> = sqlx::query_as(&format!(
            "SELECT {MESSAGE_COLUMNS} FROM messages m {MESSAGE_JOINS}
             WHERE m.conversation_id = $1 AND m.kept_at IS NOT NULL
             ORDER BY m.kept_at DESC
             LIMIT 500"
        ))
        .bind(conversation_id)
        .fetch_all(&self.pool)
        .await?;
        let mut messages: Vec<Message> = rows.into_iter().map(Message::from).collect();
        self.decorate(&mut messages).await?;
        Ok(messages)
    }

    /// Deletes up to `limit` messages whose time is up (never kept ones), for
    /// real: text, reactions and file records go with them.
    pub async fn take_faded(&self, limit: i64) -> sqlx::Result<Faded> {
        let mut tx = self.pool.begin().await?;
        let messages: Vec<(i64, i64)> = sqlx::query_as(
            "SELECT conversation_id, id FROM messages
             WHERE fade_at <= now() AND kept_at IS NULL
             ORDER BY fade_at
             LIMIT $1
             FOR UPDATE SKIP LOCKED",
        )
        .bind(limit)
        .fetch_all(&mut *tx)
        .await?;
        if messages.is_empty() {
            return Ok(Faded::default());
        }
        let ids: Vec<i64> = messages.iter().map(|&(_, id)| id).collect();
        let files: Vec<FileKeys> = sqlx::query_as(
            "DELETE FROM attachments WHERE message_id = ANY($1) RETURNING object_key, has_thumb",
        )
        .bind(&ids)
        .fetch_all(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM messages WHERE id = ANY($1)")
            .bind(&ids)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(Faded { messages, files })
    }
}

#[cfg(test)]
mod tests {
    use sqlx::PgPool;

    use super::super::test_user as user;
    use super::*;

    #[sqlx::test]
    async fn faded_messages_go_but_kept_ones_stay(pool: PgPool) {
        let db = Db::from_pool(pool);
        let (a, b) = (user(&db, "a1").await, user(&db, "b1").await);
        let conv = db.direct_conversation(a.id, b.id).await.unwrap();
        let before = db
            .insert_message(conv, &a, "stays", None, &[])
            .await
            .unwrap()
            .unwrap();
        assert_eq!(before.fade_at, None);

        db.set_fade(conv, Some(3600), a.id).await.unwrap();
        let fading = db
            .insert_message(conv, &a, "fades", None, &[])
            .await
            .unwrap()
            .unwrap();
        let kept = db
            .insert_message(conv, &b, "kept", None, &[])
            .await
            .unwrap()
            .unwrap();
        assert!(fading.fade_at.is_some());
        db.set_kept(kept.id, Some(a.id)).await.unwrap();

        // Pretend the hour has passed.
        sqlx::query(
            "UPDATE messages SET fade_at = now() - interval '1 minute' WHERE fade_at IS NOT NULL",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        let faded = db.take_faded(100).await.unwrap();
        assert_eq!(faded.messages, [(conv, fading.id)]);

        let left: Vec<_> = db
            .history(conv, None, 10)
            .await
            .unwrap()
            .into_iter()
            .map(|m| m.body)
            .collect();
        assert_eq!(left, ["stays", "kept"]);
        let shelf = db.kept_messages(conv).await.unwrap();
        assert_eq!(shelf[0].kept_by.as_deref(), Some("a1"));
    }
}
