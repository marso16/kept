use proto::{Message, ReportReason, ReportView};

use super::{Db, User};

#[derive(sqlx::FromRow)]
struct ReportRow {
    id: i64,
    reporter_username: String,
    reported_username: String,
    reported_suspended: bool,
    reason: String,
    note: String,
    message_id: Option<i64>,
    message_body: Option<String>,
    message_files: Vec<String>,
    message_sent_at: Option<i64>,
    message_gone: bool,
    status: String,
    resolution: Option<String>,
    resolved_by: Option<String>,
    created_at: i64,
}

impl From<ReportRow> for ReportView {
    fn from(r: ReportRow) -> Self {
        ReportView {
            id: r.id,
            reporter: r.reporter_username,
            reported: r.reported_username,
            reported_suspended: r.reported_suspended,
            reason: r.reason,
            note: r.note,
            message_id: r.message_id,
            message_body: r.message_body,
            message_files: r.message_files,
            message_sent_at: r.message_sent_at,
            message_gone: r.message_gone,
            status: r.status,
            resolution: r.resolution,
            resolved_by: r.resolved_by,
            created_at: r.created_at,
        }
    }
}

/// What a moderator acts on.
#[derive(sqlx::FromRow)]
pub struct ReportTarget {
    pub reported_user_id: Option<i64>,
    pub message_id: Option<i64>,
}

impl Db {
    /// Whether the two have anything to do with each other: a contact row of
    /// any kind (requests and blocks included) or a shared conversation.
    pub async fn related(&self, a: i64, b: i64) -> sqlx::Result<bool> {
        sqlx::query_scalar(
            "SELECT EXISTS (
                 SELECT 1 FROM contacts
                 WHERE LEAST(requester_id, addressee_id) = LEAST($1, $2)
                   AND GREATEST(requester_id, addressee_id) = GREATEST($1, $2))
             OR EXISTS (
                 SELECT 1 FROM conversation_members x
                 JOIN conversation_members y ON y.conversation_id = x.conversation_id
                 WHERE x.user_id = $1 AND y.user_id = $2)",
        )
        .bind(a)
        .bind(b)
        .fetch_one(&self.pool)
        .await
    }

    /// Returns false if this person already reported this message.
    pub async fn insert_report(
        &self,
        reporter: &User,
        reported: &User,
        message: Option<&Message>,
        reason: ReportReason,
        note: &str,
    ) -> sqlx::Result<bool> {
        let files: Vec<String> = message
            .map(|m| m.attachments.iter().map(|a| a.name.clone()).collect())
            .unwrap_or_default();
        let inserted = sqlx::query(
            "INSERT INTO reports (reporter_id, reporter_username, reported_user_id, reported_username,
                                  message_id, reason, note, message_body, message_files, message_sent_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
                     CASE WHEN $10::BIGINT IS NULL THEN NULL ELSE to_timestamp($10::BIGINT / 1000.0) END)
             ON CONFLICT (reporter_id, message_id) DO NOTHING",
        )
        .bind(reporter.id)
        .bind(&reporter.username)
        .bind(reported.id)
        .bind(&reported.username)
        .bind(message.map(|m| m.id))
        .bind(reason.as_str())
        .bind(note)
        .bind(message.map(|m| m.body.clone()))
        .bind(&files)
        .bind(message.map(|m| m.sent_at))
        .execute(&self.pool)
        .await?
        .rows_affected();
        Ok(inserted == 1)
    }

    /// Newest first; `status` None lists every report.
    pub async fn reports(&self, status: Option<&str>) -> sqlx::Result<Vec<ReportView>> {
        let rows: Vec<ReportRow> = sqlx::query_as(
            "SELECT r.id, r.reporter_username, r.reported_username,
                    COALESCE(u.suspended_at IS NOT NULL, false) AS reported_suspended,
                    r.reason, r.note, r.message_id, r.message_body, r.message_files,
                    (extract(epoch FROM r.message_sent_at) * 1000)::BIGINT AS message_sent_at,
                    (r.message_body IS NOT NULL AND (m.id IS NULL OR m.deleted_at IS NOT NULL)) AS message_gone,
                    r.status, r.resolution, r.resolved_by,
                    (extract(epoch FROM r.created_at) * 1000)::BIGINT AS created_at
             FROM reports r
             LEFT JOIN users u ON u.id = r.reported_user_id
             LEFT JOIN messages m ON m.id = r.message_id
             WHERE ($1::TEXT IS NULL OR r.status = $1)
             ORDER BY r.created_at DESC
             LIMIT 200",
        )
        .bind(status)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(ReportView::from).collect())
    }

    pub async fn report_target(&self, id: i64) -> sqlx::Result<Option<ReportTarget>> {
        sqlx::query_as("SELECT reported_user_id, message_id FROM reports WHERE id = $1")
            .bind(id)
            .fetch_optional(&self.pool)
            .await
    }

    pub async fn resolve_report(
        &self,
        id: i64,
        status: &str,
        resolution: &str,
        by: &str,
    ) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE reports SET status = $2, resolution = $3, resolved_by = $4, resolved_at = now()
             WHERE id = $1",
        )
        .bind(id)
        .bind(status)
        .bind(resolution)
        .bind(by)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn is_suspended(&self, user_id: i64) -> sqlx::Result<bool> {
        sqlx::query_scalar("SELECT suspended_at IS NOT NULL FROM users WHERE id = $1")
            .bind(user_id)
            .fetch_one(&self.pool)
            .await
    }

    /// Suspends the account and ends every session (their notifications too).
    pub async fn suspend_user(&self, user_id: i64) -> sqlx::Result<()> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("UPDATE users SET suspended_at = now() WHERE id = $1")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await
    }

    pub async fn unsuspend_user(&self, user_id: i64) -> sqlx::Result<()> {
        sqlx::query("UPDATE users SET suspended_at = NULL WHERE id = $1")
            .bind(user_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}
