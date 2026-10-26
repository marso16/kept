//! Send later: messages written now and delivered at a chosen time, even if
//! the writer is offline then. Only the writer sees them until they go out.

use proto::{MAX_SCHEDULED, ScheduleRequest, ScheduledMessage, ServerEvent};

use crate::AppState;
use crate::chat::{can_write, check_body, deliver};
use crate::conversations::membership;
use crate::db::{DueMessage, User, now_millis};
use crate::error::AppError;
use crate::push::{self, Notification};

/// The earliest and latest a message can be scheduled for.
const MIN_AHEAD_MS: i64 = 30_000;
const MAX_AHEAD_MS: i64 = 366 * 24 * 3600 * 1000;
/// Messages sent per database round trip.
const BATCH: i64 = 100;

fn check_time(send_at: i64) -> Result<(), AppError> {
    let now = now_millis();
    if send_at < now + MIN_AHEAD_MS {
        return Err(AppError::BadRequest(
            "pick a time at least a minute from now".into(),
        ));
    }
    if send_at > now + MAX_AHEAD_MS {
        return Err(AppError::BadRequest(
            "messages can be scheduled up to a year ahead".into(),
        ));
    }
    Ok(())
}

/// My other devices refresh their list of waiting messages.
fn changed(state: &AppState, me: i64, conversation_id: i64) {
    state
        .hub
        .send(me, &ServerEvent::ScheduledChanged { conversation_id });
}

pub async fn list(
    state: &AppState,
    me: &User,
    conversation_id: i64,
) -> Result<Vec<ScheduledMessage>, AppError> {
    membership(state, me, conversation_id).await?;
    Ok(state.db.scheduled_in(me.id, conversation_id).await?)
}

pub async fn schedule(
    state: &AppState,
    me: &User,
    conversation_id: i64,
    req: &ScheduleRequest,
) -> Result<Vec<ScheduledMessage>, AppError> {
    check_body(&req.body, false)?;
    check_time(req.send_at)?;
    can_write(state, me, conversation_id).await?;
    crate::e2e::check_sealed(state, conversation_id, &req.body, false).await?;
    if let Some(id) = req.reply_to {
        let quoted = state.db.message_meta(id).await?;
        if !quoted.is_some_and(|q| q.conversation_id == conversation_id) {
            return Err(AppError::BadRequest(
                "you can only reply to a message in this conversation".into(),
            ));
        }
    }
    if state.db.scheduled_count(me.id).await? >= MAX_SCHEDULED {
        return Err(AppError::BadRequest(format!(
            "you can have {MAX_SCHEDULED} messages waiting; send or cancel some first"
        )));
    }
    state
        .db
        .insert_scheduled(conversation_id, me.id, &req.body, req.reply_to, req.send_at)
        .await?;
    changed(state, me.id, conversation_id);
    list(state, me, conversation_id).await
}

pub async fn reschedule(
    state: &AppState,
    me: &User,
    id: i64,
    send_at: i64,
) -> Result<Vec<ScheduledMessage>, AppError> {
    check_time(send_at)?;
    let conversation_id = state
        .db
        .reschedule(id, me.id, send_at)
        .await?
        .ok_or_else(not_found)?;
    changed(state, me.id, conversation_id);
    list(state, me, conversation_id).await
}

fn not_found() -> AppError {
    AppError::NotFound("that message was already sent or cancelled".into())
}

pub async fn cancel(state: &AppState, me: &User, id: i64) -> Result<(), AppError> {
    let taken = state
        .db
        .take_scheduled(id, me.id)
        .await?
        .ok_or_else(not_found)?;
    changed(state, me.id, taken.conversation_id);
    Ok(())
}

pub async fn send_now(state: &AppState, me: &User, id: i64) -> Result<(), AppError> {
    let taken = state
        .db
        .take_scheduled(id, me.id)
        .await?
        .ok_or_else(not_found)?;
    changed(state, me.id, taken.conversation_id);
    send(state, me, &taken).await
}

async fn send(state: &AppState, sender: &User, due: &DueMessage) -> Result<(), AppError> {
    // The quoted message may have been deleted or faded meanwhile.
    let reply_to = match due.reply_to {
        Some(id) => state
            .db
            .message_meta(id)
            .await?
            .filter(|q| q.conversation_id == due.conversation_id && !q.deleted)
            .map(|_| id),
        None => None,
    };
    deliver(
        state,
        sender,
        due.conversation_id,
        crate::chat::Outgoing {
            body: &due.body,
            reply_to,
            // Sealed when it was written; the chat may have new keys since.
            any_epoch: true,
            ..Default::default()
        },
    )
    .await?;
    Ok(())
}

/// Sends every message whose time has come. One that cannot go out (the
/// writer left the group, or is no longer a contact) is dropped, and the
/// writer is told.
pub async fn sweep(state: &AppState) -> Result<(), AppError> {
    loop {
        let due = state.db.take_due(BATCH).await?;
        let count = due.len() as i64;
        for message in due {
            let Some(sender) = state.db.user_by_id(message.sender_id).await? else {
                continue;
            };
            if state.db.is_suspended(sender.id).await? {
                continue;
            }
            changed(state, sender.id, message.conversation_id);
            if let Err(e) = send(state, &sender, &message).await {
                tracing::info!(id = message.id, "scheduled message not sent: {e:?}");
                push::notify(
                    state,
                    vec![sender.id],
                    Notification {
                        title: "A scheduled message was not sent".into(),
                        body: "Open the chat to see it and send it again.".into(),
                        tag: format!("scheduled-{}", message.id),
                        url: format!("/?c={}", message.conversation_id),
                        ..Default::default()
                    },
                );
            }
        }
        if count < BATCH {
            return Ok(());
        }
    }
}
