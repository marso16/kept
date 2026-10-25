//! Queries for calm mode: quiet hours, pauses, break-through and receipts.

use super::Db;

/// One user's quiet settings, and whether a given sender may break through.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct QuietRow {
    pub user_id: i64,
    pub quiet_enabled: bool,
    pub quiet_start: i16,
    pub quiet_end: i16,
    pub timezone: String,
    /// Unix milliseconds; notifications are paused until then.
    pub quiet_until: Option<i64>,
    pub breaks_through: bool,
    /// Messages wait for one daily digest at `digest_time` (minutes after local midnight).
    pub digest_enabled: bool,
    pub digest_time: i16,
    /// Unix milliseconds of the last digest sent.
    pub digest_sent_at: Option<i64>,
    pub mentions_break_through: bool,
}

const QUIET_COLUMNS: &str =
    "u.id AS user_id, u.quiet_enabled, u.quiet_start, u.quiet_end, u.timezone,
    (extract(epoch FROM u.quiet_until) * 1000)::BIGINT AS quiet_until,
    u.digest_enabled, u.digest_time, u.mentions_break_through,
    (extract(epoch FROM u.digest_sent_at) * 1000)::BIGINT AS digest_sent_at";

impl Db {
    pub async fn quiet_settings(&self, user_id: i64) -> sqlx::Result<QuietRow> {
        sqlx::query_as(&format!(
            "SELECT {QUIET_COLUMNS}, false AS breaks_through FROM users u WHERE u.id = $1"
        ))
        .bind(user_id)
        .fetch_one(&self.pool)
        .await
    }

    /// Quiet settings of each recipient, and whether `sender` is on their
    /// break-through list while still being their contact.
    pub async fn quiet_for(&self, recipients: &[i64], sender: i64) -> sqlx::Result<Vec<QuietRow>> {
        sqlx::query_as(&format!(
            "SELECT {QUIET_COLUMNS},
                    EXISTS (SELECT 1 FROM break_through b WHERE b.user_id = u.id AND b.contact_id = $2)
                    AND EXISTS (
                        SELECT 1 FROM contacts c
                        WHERE LEAST(c.requester_id, c.addressee_id) = LEAST(u.id, $2)
                          AND GREATEST(c.requester_id, c.addressee_id) = GREATEST(u.id, $2)
                          AND c.status = 'accepted') AS breaks_through
             FROM users u WHERE u.id = ANY($1)"
        ))
        .bind(recipients)
        .bind(sender)
        .fetch_all(&self.pool)
        .await
    }

    pub async fn set_quiet_hours(
        &self,
        user_id: i64,
        enabled: bool,
        start: i16,
        end: i16,
        timezone: &str,
    ) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE users SET quiet_enabled = $2, quiet_start = $3, quiet_end = $4, timezone = $5
             WHERE id = $1",
        )
        .bind(user_id)
        .bind(enabled)
        .bind(start)
        .bind(end)
        .bind(timezone)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// None resumes notifications.
    pub async fn set_quiet_until(&self, user_id: i64, until_ms: Option<i64>) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE users SET quiet_until =
                 CASE WHEN $2::BIGINT IS NULL THEN NULL ELSE to_timestamp($2::BIGINT / 1000.0) END
             WHERE id = $1",
        )
        .bind(user_id)
        .bind(until_ms)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn read_receipts(&self, user_id: i64) -> sqlx::Result<bool> {
        sqlx::query_scalar("SELECT show_read_receipts FROM users WHERE id = $1")
            .bind(user_id)
            .fetch_one(&self.pool)
            .await
    }

    pub async fn set_read_receipts(&self, user_id: i64, show: bool) -> sqlx::Result<()> {
        sqlx::query("UPDATE users SET show_read_receipts = $2 WHERE id = $1")
            .bind(user_id)
            .bind(show)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Members who get `reader`'s read receipts in a conversation: only when
    /// both share receipts.
    pub async fn receipt_audience(
        &self,
        conversation_id: i64,
        reader: i64,
    ) -> sqlx::Result<Vec<i64>> {
        sqlx::query_scalar(
            "SELECT cm.user_id FROM conversation_members cm
             JOIN users u ON u.id = cm.user_id
             JOIN users r ON r.id = $2
             WHERE cm.conversation_id = $1 AND cm.user_id <> $2
               AND u.show_read_receipts AND r.show_read_receipts",
        )
        .bind(conversation_id)
        .bind(reader)
        .fetch_all(&self.pool)
        .await
    }

    pub async fn conversation_ids(&self, user_id: i64) -> sqlx::Result<Vec<i64>> {
        sqlx::query_scalar("SELECT conversation_id FROM conversation_members WHERE user_id = $1")
            .bind(user_id)
            .fetch_all(&self.pool)
            .await
    }

    pub async fn break_through_names(&self, user_id: i64) -> sqlx::Result<Vec<String>> {
        sqlx::query_scalar(
            "SELECT u.username FROM break_through b JOIN users u ON u.id = b.contact_id
             WHERE b.user_id = $1 ORDER BY lower(u.username)",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await
    }

    pub async fn set_break_through(
        &self,
        user_id: i64,
        contact_id: i64,
        on: bool,
    ) -> sqlx::Result<()> {
        let sql = if on {
            "INSERT INTO break_through (user_id, contact_id) VALUES ($1, $2) ON CONFLICT DO NOTHING"
        } else {
            "DELETE FROM break_through WHERE user_id = $1 AND contact_id = $2"
        };
        sqlx::query(sql)
            .bind(user_id)
            .bind(contact_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn record_missed(&self, user_id: i64, conversation_id: i64) -> sqlx::Result<()> {
        sqlx::query(
            "INSERT INTO quiet_missed (user_id, conversation_id, messages) VALUES ($1, $2, 1)
             ON CONFLICT (user_id, conversation_id)
             DO UPDATE SET messages = quiet_missed.messages + 1",
        )
        .bind(user_id)
        .bind(conversation_id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn users_with_missed(&self) -> sqlx::Result<Vec<i64>> {
        sqlx::query_scalar("SELECT DISTINCT user_id FROM quiet_missed")
            .fetch_all(&self.pool)
            .await
    }

    /// Held-back message counts per conversation, cleared as they are read.
    pub async fn take_missed(&self, user_id: i64) -> sqlx::Result<Vec<(i64, i32)>> {
        sqlx::query_as(
            "DELETE FROM quiet_missed WHERE user_id = $1 RETURNING conversation_id, messages",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await
    }

    /// What `user_id` calls each chat: the group's name, or the other person's.
    pub async fn chat_names(&self, user_id: i64, ids: &[i64]) -> sqlx::Result<Vec<(i64, String)>> {
        sqlx::query_as(
            "SELECT c.id, COALESCE(c.title, (
                 SELECT u.username FROM conversation_members cm JOIN users u ON u.id = cm.user_id
                 WHERE cm.conversation_id = c.id AND cm.user_id <> $1 LIMIT 1), 'a chat')
             FROM conversations c WHERE c.id = ANY($2)",
        )
        .bind(user_id)
        .bind(ids)
        .fetch_all(&self.pool)
        .await
    }

    pub async fn set_digest(
        &self,
        user_id: i64,
        enabled: bool,
        time: i16,
        timezone: Option<&str>,
    ) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE users SET digest_enabled = $2, digest_time = $3, timezone = COALESCE($4, timezone)
             WHERE id = $1",
        )
        .bind(user_id)
        .bind(enabled)
        .bind(time)
        .bind(timezone)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn mark_digest_sent(&self, user_id: i64) -> sqlx::Result<()> {
        sqlx::query("UPDATE users SET digest_sent_at = now() WHERE id = $1")
            .bind(user_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn set_mentions_break_through(&self, user_id: i64, on: bool) -> sqlx::Result<()> {
        sqlx::query("UPDATE users SET mentions_break_through = $2 WHERE id = $1")
            .bind(user_id)
            .bind(on)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}
