//! Uploading and serving files. Every file belongs to a conversation, and
//! only its members can fetch it; the bucket itself stays private.

use std::sync::{Arc, LazyLock};
use std::time::Duration;

use tokio::sync::Semaphore;

use proto::{Attachment, MAX_ATTACHMENT_BYTES, MAX_VOICE_MS, MAX_WAVEFORM_BARS, Voice};

use crate::AppState;
use crate::auth::new_token;
use crate::chat::can_write;
use crate::conversations::membership;
use crate::db::{FileKeys, NewAttachment, StoredFile, User};
use crate::error::AppError;
use crate::storage::{Storage, thumb_key};
use crate::thumbs;

const HOUR: Duration = Duration::from_secs(3600);
const UPLOADS_PER_HOUR: usize = 200;

/// Images decoded at the same time. Each can use up to 256 MB, so a burst of
/// big photos waits its turn instead of running the server out of memory.
pub(crate) static DECODES: LazyLock<Semaphore> = LazyLock::new(|| Semaphore::new(2));

fn storage(state: &AppState) -> Result<&Arc<Storage>, AppError> {
    state
        .storage
        .as_ref()
        .ok_or_else(|| AppError::Unavailable("attachments are not set up on this server".into()))
}

/// A safe display name: no folders, no control characters, not too long.
fn clean_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base.chars().filter(|c| !c.is_control()).take(120).collect();
    let cleaned = cleaned.trim().trim_start_matches('.');
    if cleaned.is_empty() {
        "file".into()
    } else {
        cleaned.to_owned()
    }
}

/// The client's claimed type, if it looks like one; it is only used as a hint
/// for downloads, never to decide whether something is shown inline.
fn clean_mime(mime: Option<&str>) -> String {
    let mime = mime.unwrap_or("").split(';').next().unwrap_or("").trim();
    let valid = mime.len() <= 100
        && mime.split_once('/').is_some_and(|(a, b)| {
            let ok = |s: &str| {
                !s.is_empty()
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"+-.".contains(&c))
            };
            ok(a) && ok(b)
        });
    if valid {
        mime.to_ascii_lowercase()
    } else {
        "application/octet-stream".into()
    }
}

/// A voice message must be audio, with a sensible length and waveform.
fn check_voice(voice: &Voice) -> Result<(), AppError> {
    if !(1..=MAX_VOICE_MS).contains(&voice.duration_ms) {
        return Err(AppError::BadRequest(format!(
            "a voice message can be at most {} minutes",
            MAX_VOICE_MS / 60_000
        )));
    }
    if voice.waveform.len() > MAX_WAVEFORM_BARS {
        return Err(AppError::BadRequest("the waveform is too long".into()));
    }
    Ok(())
}

/// What came with an uploaded file besides its bytes.
pub struct UploadInfo<'a> {
    pub name: &'a str,
    pub claimed_mime: Option<&'a str>,
    pub voice: Option<Voice>,
    /// Videos: re-encode smaller; None keeps the original.
    pub quality: Option<crate::video::Quality>,
    /// Encrypted on the device (end to end): stored as it came, unread.
    pub encrypted: bool,
}

pub async fn upload(
    state: &AppState,
    me: &User,
    conversation_id: i64,
    info: UploadInfo<'_>,
    bytes: Vec<u8>,
) -> Result<Attachment, AppError> {
    // Fail early when file storage is off.
    storage(state)?;
    if bytes.is_empty() {
        return Err(AppError::BadRequest("the file is empty".into()));
    }
    if bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(AppError::BadRequest(format!(
            "files can be at most {} MB",
            MAX_ATTACHMENT_BYTES / (1024 * 1024)
        )));
    }
    if !state
        .limiter
        .hit(&format!("upload:{}", me.id), UPLOADS_PER_HOUR, HOUR)
    {
        return Err(AppError::TooManyRequests);
    }
    can_write(state, me, conversation_id).await?;
    if !info.encrypted {
        return Err(AppError::BadRequest(
            "Kept now encrypts every file end to end. Update Kept (or reload the page) to send files."
                .into(),
        ));
    }
    if let Some(voice) = &info.voice {
        check_voice(voice)?;
    }
    store_sealed(state, me, conversation_id, info.voice, bytes).await
}

/// An encrypted file: no name, type, size of picture or preview can be read
/// from it, so it is stored as it came. Its name and type travel sealed in
/// the message that sends it.
async fn store_sealed(
    state: &AppState,
    me: &User,
    conversation_id: i64,
    voice: Option<Voice>,
    bytes: Vec<u8>,
) -> Result<Attachment, AppError> {
    let storage = storage(state)?;
    let key = format!("{conversation_id}/{}", new_token());
    let mime = "application/octet-stream";
    storage.put(&key, &bytes, mime).await?;
    let saved = state
        .db
        .insert_attachment(&NewAttachment {
            conversation_id,
            uploader_id: me.id,
            object_key: &key,
            file_name: "encrypted",
            mime,
            size_bytes: bytes.len() as i64,
            width: None,
            height: None,
            has_thumb: false,
            voice: voice.as_ref(),
        })
        .await;
    match saved {
        Ok(attachment) => Ok(attachment),
        Err(e) => {
            delete_files(
                state,
                vec![FileKeys {
                    object_key: key,
                    has_thumb: false,
                }],
            );
            Err(e.into())
        }
    }
}

/// Files from before end-to-end encryption, still read here: re-encoded,
/// checked and given previews. Kept for the tests of that processing.
#[allow(dead_code)]
async fn store_readable(
    state: &AppState,
    me: &User,
    conversation_id: i64,
    info: UploadInfo<'_>,
    bytes: Vec<u8>,
) -> Result<Attachment, AppError> {
    let storage = storage(state)?;
    let UploadInfo {
        name,
        claimed_mime,
        voice,
        quality,
        ..
    } = info;

    // Standard or HD video: a smaller MP4 replaces the upload, when it is smaller.
    let mut bytes = bytes;
    let mut name = name.to_owned();
    let mut claimed_mime = claimed_mime.map(str::to_owned);
    let is_video = claimed_mime
        .as_deref()
        .is_some_and(|m| m.starts_with("video/"));
    if let (true, Some(quality)) = (is_video, quality)
        && let Some(smaller) = crate::video::compress(&bytes, quality).await
    {
        bytes = smaller;
        claimed_mime = Some("video/mp4".into());
        let stem = name
            .rsplit_once('.')
            .map_or(name.as_str(), |(stem, _)| stem);
        name = format!("{stem}.mp4");
    }
    let claimed_mime = claimed_mime.as_deref();
    let name = name.as_str();

    let bytes = Arc::new(bytes);
    let image = {
        let bytes = Arc::clone(&bytes);
        let _turn = DECODES
            .acquire()
            .await
            .map_err(|_| AppError::Unavailable("the server is shutting down".into()))?;
        tokio::task::spawn_blocking(move || thumbs::inspect(&bytes)).await?
    };
    let key = format!("{conversation_id}/{}", new_token());
    let mime = match &image {
        Some(img) => img.mime.to_owned(),
        None => clean_mime(claimed_mime),
    };
    if let Some(voice) = &voice {
        check_voice(voice)?;
    }
    storage.put(&key, &bytes, &mime).await?;
    if let Some(img) = &image {
        storage
            .put(&thumb_key(&key), &img.thumb_jpeg, "image/jpeg")
            .await?;
    }

    let name = clean_name(name);
    let saved = state
        .db
        .insert_attachment(&NewAttachment {
            conversation_id,
            uploader_id: me.id,
            object_key: &key,
            file_name: &name,
            mime: &mime,
            size_bytes: bytes.len() as i64,
            width: image.as_ref().map(|i| i.width as i32),
            height: image.as_ref().map(|i| i.height as i32),
            has_thumb: image.is_some(),
            voice: voice.as_ref(),
        })
        .await;
    match saved {
        Ok(attachment) => Ok(attachment),
        Err(e) => {
            delete_files(
                state,
                vec![FileKeys {
                    object_key: key,
                    has_thumb: image.is_some(),
                }],
            );
            Err(e.into())
        }
    }
}

/// A file ready to stream to the browser.
pub struct Served {
    pub stream: s3::request::DataStream,
    pub mime: String,
    pub name: String,
    /// Known for originals, so the browser can show download progress.
    pub size: Option<i64>,
    /// Show in the browser (safe image types) rather than download.
    pub inline: bool,
}

fn not_found() -> AppError {
    AppError::NotFound("no such file".into())
}

/// Checks that `me` may see the file: a member of its conversation, and for
/// an upload not sent yet, the uploader.
async fn visible_file(
    state: &AppState,
    me: &User,
    id: i64,
    thumb: bool,
) -> Result<StoredFile, AppError> {
    let file = state.db.stored_file(id).await?.ok_or_else(not_found)?;
    membership(state, me, file.conversation_id)
        .await
        .map_err(|_| not_found())?;
    if file.message_id.is_none() && file.uploader_id != me.id {
        return Err(not_found());
    }
    if thumb && !file.has_thumb {
        return Err(not_found());
    }
    Ok(file)
}

/// A signed link the browser can load or download directly.
pub async fn link(state: &AppState, me: &User, id: i64, thumb: bool) -> Result<String, AppError> {
    storage(state)?;
    visible_file(state, me, id, thumb).await?;
    Ok(state.links.link(id, thumb))
}

/// Serves a file for a signed link; the signature stands in for the login.
pub async fn open_link(
    state: &AppState,
    id: i64,
    thumb: bool,
    expires: i64,
    sig: &str,
) -> Result<Served, AppError> {
    if !state.links.verify(id, thumb, expires, sig) {
        return Err(AppError::Forbidden(
            "this link has expired; open the file again from the chat".into(),
        ));
    }
    let file = state.db.stored_file(id).await?.ok_or_else(not_found)?;
    if thumb && !file.has_thumb {
        return Err(not_found());
    }
    serve(state, file, thumb).await
}

/// The same, for API clients that send their login token.
pub async fn download(
    state: &AppState,
    me: &User,
    id: i64,
    thumb: bool,
) -> Result<Served, AppError> {
    let file = visible_file(state, me, id, thumb).await?;
    serve(state, file, thumb).await
}

async fn serve(state: &AppState, file: StoredFile, thumb: bool) -> Result<Served, AppError> {
    let storage = storage(state)?;
    let key = if thumb {
        thumb_key(&file.object_key)
    } else {
        file.object_key.clone()
    };
    Ok(Served {
        stream: storage.stream(&key).await?,
        mime: if thumb {
            "image/jpeg".into()
        } else {
            file.mime.clone()
        },
        size: (!thumb).then_some(file.size_bytes),
        inline: thumb || thumbs::is_inline_image(&file.mime),
        name: file.file_name,
    })
}

/// Deletes files from storage in the background; failures are only logged
/// (the database no longer points at them either way).
pub fn delete_files(state: &AppState, files: Vec<FileKeys>) {
    let Some(storage) = state.storage.clone() else {
        return;
    };
    if files.is_empty() {
        return;
    }
    tokio::spawn(async move {
        for file in files {
            let mut keys = vec![file.object_key.clone()];
            if file.has_thumb {
                keys.push(thumb_key(&file.object_key));
            }
            for key in keys {
                if let Err(e) = storage.delete(&key).await {
                    tracing::warn!("deleting {key}: {e:#}");
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_types_are_cleaned() {
        assert_eq!(clean_name("../../etc/passwd"), "passwd");
        assert_eq!(clean_name("C:\\Users\\me\\photo.jpg"), "photo.jpg");
        assert_eq!(clean_name(".hidden"), "hidden");
        assert_eq!(clean_name(""), "file");
        assert_eq!(clean_mime(Some("application/pdf")), "application/pdf");
        assert_eq!(clean_mime(Some("text/html; charset=utf-8")), "text/html");
        assert_eq!(clean_mime(Some("nonsense")), "application/octet-stream");
        assert_eq!(clean_mime(None), "application/octet-stream");
    }
}
