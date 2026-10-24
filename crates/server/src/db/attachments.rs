use std::collections::HashMap;

use proto::{Attachment, Message, Voice};

use super::Db;

#[derive(sqlx::FromRow)]
struct AttachmentRow {
    id: i64,
    message_id: Option<i64>,
    file_name: String,
    mime: String,
    size_bytes: i64,
    width: Option<i32>,
    height: Option<i32>,
    has_thumb: bool,
    duration_ms: Option<i32>,
    waveform: Option<Vec<u8>>,
}

impl From<AttachmentRow> for Attachment {
    fn from(row: AttachmentRow) -> Self {
        Attachment {
            id: row.id,
            name: row.file_name,
            mime: row.mime,
            size: row.size_bytes,
            width: row.width,
            height: row.height,
            has_thumb: row.has_thumb,
            voice: row.duration_ms.map(|duration_ms| Voice {
                duration_ms,
                waveform: row.waveform.unwrap_or_default(),
            }),
        }
    }
}

const ATTACHMENT_COLUMNS: &str =
    "id, message_id, file_name, mime, size_bytes, width, height, has_thumb, duration_ms, waveform";

/// Everything needed to check access to a stored file and serve it.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct StoredFile {
    pub conversation_id: i64,
    pub uploader_id: i64,
    pub message_id: Option<i64>,
    pub object_key: String,
    pub file_name: String,
    pub mime: String,
    pub size_bytes: i64,
    pub has_thumb: bool,
}

/// Storage keys to delete for a removed file.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct FileKeys {
    pub object_key: String,
    pub has_thumb: bool,
}

pub struct NewAttachment<'a> {
    pub conversation_id: i64,
    pub uploader_id: i64,
    pub object_key: &'a str,
    pub file_name: &'a str,
    pub mime: &'a str,
    pub size_bytes: i64,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub has_thumb: bool,
    pub voice: Option<&'a Voice>,
}

impl Db {
    pub async fn insert_attachment(&self, a: &NewAttachment<'_>) -> sqlx::Result<Attachment> {
        let row: AttachmentRow = sqlx::query_as(&format!(
            "INSERT INTO attachments
                 (conversation_id, uploader_id, object_key, file_name, mime, size_bytes,
                  width, height, has_thumb, duration_ms, waveform)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             RETURNING {ATTACHMENT_COLUMNS}"
        ))
        .bind(a.conversation_id)
        .bind(a.uploader_id)
        .bind(a.object_key)
        .bind(a.file_name)
        .bind(a.mime)
        .bind(a.size_bytes)
        .bind(a.width)
        .bind(a.height)
        .bind(a.has_thumb)
        .bind(a.voice.map(|v| v.duration_ms))
        .bind(a.voice.map(|v| v.waveform.as_slice()))
        .fetch_one(&self.pool)
        .await?;
        Ok(row.into())
    }

    pub async fn stored_file(&self, id: i64) -> sqlx::Result<Option<StoredFile>> {
        sqlx::query_as(
            "SELECT conversation_id, uploader_id, message_id, object_key, file_name, mime,
                    size_bytes, has_thumb
             FROM attachments WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
    }

    /// Puts each message's files on it (deleted messages have none).
    pub async fn fill_attachments(&self, messages: &mut [Message]) -> sqlx::Result<()> {
        let ids: Vec<i64> = messages
            .iter()
            .filter(|m| !m.deleted)
            .map(|m| m.id)
            .collect();
        if ids.is_empty() {
            return Ok(());
        }
        let rows: Vec<AttachmentRow> = sqlx::query_as(&format!(
            "SELECT {ATTACHMENT_COLUMNS} FROM attachments WHERE message_id = ANY($1) ORDER BY id"
        ))
        .bind(&ids)
        .fetch_all(&self.pool)
        .await?;
        let mut by_message: HashMap<i64, Vec<Attachment>> = HashMap::new();
        for row in rows {
            if let Some(message_id) = row.message_id {
                by_message.entry(message_id).or_default().push(row.into());
            }
        }
        for m in messages {
            m.attachments = by_message.remove(&m.id).unwrap_or_default();
        }
        Ok(())
    }

    /// Removes a deleted message's files from the database, returning what to
    /// delete from storage.
    pub async fn take_message_files(&self, message_id: i64) -> sqlx::Result<Vec<FileKeys>> {
        sqlx::query_as(
            "DELETE FROM attachments WHERE message_id = $1 RETURNING object_key, has_thumb",
        )
        .bind(message_id)
        .fetch_all(&self.pool)
        .await
    }

    pub async fn conversation_files(&self, conversation_id: i64) -> sqlx::Result<Vec<FileKeys>> {
        sqlx::query_as("SELECT object_key, has_thumb FROM attachments WHERE conversation_id = $1")
            .bind(conversation_id)
            .fetch_all(&self.pool)
            .await
    }

    /// Forgets uploads that were never sent within `hours`, returning what to
    /// delete from storage.
    pub async fn take_stale_uploads(&self, hours: i32) -> sqlx::Result<Vec<FileKeys>> {
        sqlx::query_as(
            "DELETE FROM attachments
             WHERE message_id IS NULL AND created_at < now() - make_interval(hours => $1)
             RETURNING object_key, has_thumb",
        )
        .bind(hours)
        .fetch_all(&self.pool)
        .await
    }
}
