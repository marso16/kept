use proto::Message;

use super::Db;
use super::messages::{MESSAGE_COLUMNS, MESSAGE_JOINS, MessageRow};

impl Db {
    /// Messages matching a tsquery, newest first, only in conversations the
    /// user belongs to (optionally just one of them).
    pub async fn search_messages(
        &self,
        user_id: i64,
        tsquery: &str,
        conversation: Option<i64>,
        before: Option<i64>,
        limit: i64,
    ) -> sqlx::Result<Vec<Message>> {
        let rows: Vec<MessageRow> = sqlx::query_as(&format!(
            "SELECT {MESSAGE_COLUMNS} FROM messages m {MESSAGE_JOINS}
             WHERE m.search @@ to_tsquery('simple', $2)
               AND m.deleted_at IS NULL
               AND m.conversation_id IN
                   (SELECT conversation_id FROM conversation_members WHERE user_id = $1)
               AND ($3::BIGINT IS NULL OR m.conversation_id = $3)
               AND m.id < $4
             ORDER BY m.id DESC
             LIMIT $5"
        ))
        .bind(user_id)
        .bind(tsquery)
        .bind(conversation)
        .bind(before.unwrap_or(i64::MAX))
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        let mut messages: Vec<Message> = rows.into_iter().map(Message::from).collect();
        self.decorate(&mut messages).await?;
        Ok(messages)
    }
}
