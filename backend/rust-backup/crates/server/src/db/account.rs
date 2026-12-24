//! Queries for deleting an account and exporting its data.

use super::{Db, FileKeys};

/// What has to be cleaned up or announced when a user deletes their account.
pub struct AccountFootprint {
    pub groups: Vec<i64>,
    /// Direct conversations and the other person in each.
    pub direct: Vec<(i64, i64)>,
    /// Everyone with a contact row involving the user (any status).
    pub contacts: Vec<i64>,
    /// Files the user uploaded, and every file in their direct conversations.
    pub files: Vec<FileKeys>,
}

impl Db {
    pub async fn account_footprint(&self, user_id: i64) -> sqlx::Result<AccountFootprint> {
        let groups = sqlx::query_scalar(
            "SELECT c.id FROM conversation_members cm
             JOIN conversations c ON c.id = cm.conversation_id
             WHERE cm.user_id = $1 AND c.kind = 'group'",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?;
        let direct = sqlx::query_as(
            "SELECT id, CASE WHEN direct_low = $1 THEN direct_high ELSE direct_low END
             FROM conversations
             WHERE kind = 'direct' AND (direct_low = $1 OR direct_high = $1)",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?;
        let contacts = sqlx::query_scalar(
            "SELECT CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END
             FROM contacts WHERE requester_id = $1 OR addressee_id = $1",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?;
        let files = sqlx::query_as(
            "SELECT a.object_key, a.has_thumb FROM attachments a
             WHERE a.uploader_id = $1
                OR a.conversation_id IN (
                    SELECT id FROM conversations
                    WHERE kind = 'direct' AND (direct_low = $1 OR direct_high = $1))",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(AccountFootprint {
            groups,
            direct,
            contacts,
            files,
        })
    }

    /// Removes the user and everything that is theirs: every message they
    /// sent, their sessions, contacts, push subscriptions, uploads and direct
    /// conversations. Leave groups first, so ownership is handed over.
    pub async fn delete_account(&self, user_id: i64) -> sqlx::Result<()> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("DELETE FROM messages WHERE sender_id = $1")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await
    }
}
