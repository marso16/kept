//! Hourly housekeeping.

use std::time::Duration;

use crate::AppState;
use crate::attachments::delete_files;

/// Uploads not sent in a message within this many hours are deleted.
const UNSENT_UPLOAD_HOURS: i32 = 24;

pub fn spawn(state: AppState) {
    // Every minute: summaries for anyone whose quiet time just ended.
    let summaries = state.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        loop {
            tick.tick().await;
            crate::calm::send_summaries(&summaries).await;
        }
    });
    // Every few seconds: scheduled messages whose time has come go out.
    let scheduled = state.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(15));
        loop {
            tick.tick().await;
            if let Err(e) = crate::scheduled::sweep(&scheduled).await {
                tracing::warn!("sending scheduled messages: {e:?}");
            }
        }
    });
    // Every few minutes: messages whose time is up fade.
    let fading = state.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(5 * 60));
        loop {
            tick.tick().await;
            if let Err(e) = crate::fade::sweep(&fading).await {
                tracing::warn!("fading messages: {e:?}");
            }
        }
    });
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(3600));
        loop {
            tick.tick().await;
            // Expired sessions take their push subscriptions with them.
            if let Err(e) = state.db.delete_expired_sessions().await {
                tracing::warn!("removing expired sessions: {e}");
            }
            if let Err(e) = crate::conversations::sweep_chats_without_contact(&state).await {
                tracing::warn!("removing chats between people who are no longer contacts: {e:?}");
            }
            if let Err(e) = state.db.delete_dead_invites().await {
                tracing::warn!("removing old invite links: {e}");
            }
            if state.storage.is_some() {
                match state.db.take_stale_uploads(UNSENT_UPLOAD_HOURS).await {
                    Ok(files) => delete_files(&state, files),
                    Err(e) => tracing::warn!("cleaning unsent uploads: {e}"),
                }
            }
        }
    });
}
