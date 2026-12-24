//! Reporting abuse, and the moderator side of it.

use std::time::Duration;

use proto::{ReportAction, ReportRequest, ReportView};

use crate::AppState;
use crate::attachments::delete_files;
use crate::chat::broadcast_update;
use crate::conversations::membership;
use crate::db::User;
use crate::error::AppError;
use crate::push::{self, Notification};

const REPORTS_PER_DAY: usize = 20;
const MAX_NOTE_CHARS: usize = 500;

pub fn is_admin(state: &AppState, user: &User) -> bool {
    state.admins.contains(&user.username.to_lowercase())
}

fn require_admin(state: &AppState, user: &User) -> Result<(), AppError> {
    if is_admin(state, user) {
        Ok(())
    } else {
        Err(AppError::Forbidden("only moderators can do that".into()))
    }
}

/// Files a report about a message or a person, optionally blocking them too.
/// A message report keeps a copy of the message as evidence.
pub async fn create(state: &AppState, me: &User, req: &ReportRequest) -> Result<(), AppError> {
    let note = req.note.trim();
    if note.chars().count() > MAX_NOTE_CHARS {
        return Err(AppError::BadRequest(format!(
            "keep the note under {MAX_NOTE_CHARS} characters"
        )));
    }
    if !state.limiter.hit(
        &format!("report:{}", me.id),
        REPORTS_PER_DAY,
        Duration::from_secs(24 * 3600),
    ) {
        return Err(AppError::TooManyRequests);
    }

    let (reported, message) = match (req.message_id, req.username.as_deref()) {
        (Some(id), _) => {
            let not_found = || AppError::NotFound("no such message".into());
            let meta = state.db.message_meta(id).await?.ok_or_else(not_found)?;
            membership(state, me, meta.conversation_id)
                .await
                .map_err(|_| not_found())?;
            if meta.deleted {
                return Err(AppError::BadRequest("that message was deleted".into()));
            }
            if meta.sender_id == me.id {
                return Err(AppError::BadRequest(
                    "you cannot report your own message".into(),
                ));
            }
            let mut message = state.db.message(id).await?.ok_or_else(not_found)?;
            // Sealed: what the moderators see is the text as the reporter's
            // device opened it (said so in the moderators' view).
            if message.body.starts_with(proto::SEALED_PREFIX) {
                let quoted: String = req
                    .quoted
                    .as_deref()
                    .unwrap_or("")
                    .chars()
                    .take(proto::MAX_BODY_CHARS)
                    .collect();
                message.body = format!("As the reporter's device opened it: {quoted}");
            }
            let sender = state
                .db
                .user_by_name(&message.from)
                .await?
                .ok_or_else(not_found)?;
            (sender, Some(message))
        }
        (None, Some(username)) => {
            // Only someone you have dealt with; anything else looks the same.
            let unknown =
                || AppError::NotFound("you have nothing to report about that person".into());
            let user = state.db.user_by_name(username).await?.ok_or_else(unknown)?;
            if user.id == me.id || !state.db.related(me.id, user.id).await? {
                return Err(unknown());
            }
            (user, None)
        }
        (None, None) => {
            return Err(AppError::BadRequest(
                "say which message or person to report".into(),
            ));
        }
    };

    let new = state
        .db
        .insert_report(me, &reported, message.as_ref(), req.reason, note)
        .await?;
    if req.block {
        crate::contacts::block(state, me, &reported.username).await?;
    }
    if new {
        tracing::info!(reporter = %me.username, reported = %reported.username, reason = req.reason.as_str(), "report filed");
        notify_moderators(state, &reported.username, req.reason.as_str()).await;
    }
    Ok(())
}

async fn notify_moderators(state: &AppState, reported: &str, reason: &str) {
    let mut ids = Vec::new();
    for name in state.admins.iter() {
        if let Ok(Some(user)) = state.db.user_by_name(name).await {
            ids.push(user.id);
        }
    }
    push::notify(
        state,
        ids,
        Notification {
            title: "New report".into(),
            body: format!("{reported} was reported for {reason}"),
            tag: "reports".into(),
            url: "/?panel=reports".into(),
            ..Default::default()
        },
    );
}

pub async fn list(
    state: &AppState,
    me: &User,
    status: Option<&str>,
) -> Result<Vec<ReportView>, AppError> {
    require_admin(state, me)?;
    let status = match status {
        None | Some("all") => None,
        Some(s @ ("open" | "dismissed" | "actioned")) => Some(s),
        Some(_) => return Err(AppError::BadRequest("unknown status".into())),
    };
    Ok(state.db.reports(status).await?)
}

pub async fn resolve(
    state: &AppState,
    me: &User,
    id: i64,
    action: ReportAction,
) -> Result<(), AppError> {
    require_admin(state, me)?;
    let target = state
        .db
        .report_target(id)
        .await?
        .ok_or_else(|| AppError::NotFound("no such report".into()))?;
    let (status, resolution) = match action {
        ReportAction::Dismiss => ("dismissed", "dismissed"),
        ReportAction::DeleteMessage => {
            let message_id = target.message_id.ok_or_else(|| {
                AppError::BadRequest("this report is not about a message that still exists".into())
            })?;
            if let Some(meta) = state.db.message_meta(message_id).await?
                && !meta.deleted
            {
                state.db.delete_message(message_id).await?;
                delete_files(state, state.db.take_message_files(message_id).await?);
                broadcast_update(state, &meta, message_id).await?;
            }
            ("actioned", "message deleted")
        }
        ReportAction::Suspend => {
            let user_id = target
                .reported_user_id
                .ok_or_else(|| AppError::BadRequest("that account no longer exists".into()))?;
            state.db.suspend_user(user_id).await?;
            state.hub.sign_out(user_id, None);
            ("actioned", "account suspended")
        }
    };
    state
        .db
        .resolve_report(id, status, resolution, &me.username)
        .await?;
    tracing::info!(moderator = %me.username, report = id, resolution, "report resolved");
    Ok(())
}

pub async fn unsuspend(state: &AppState, me: &User, username: &str) -> Result<(), AppError> {
    require_admin(state, me)?;
    let user = state
        .db
        .user_by_name(username)
        .await?
        .ok_or_else(|| AppError::NotFound("no such account".into()))?;
    state.db.unsuspend_user(user.id).await?;
    tracing::info!(moderator = %me.username, username = %user.username, "account unsuspended");
    Ok(())
}
