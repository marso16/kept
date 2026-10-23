use proto::{MAX_BODY_CHARS, Message, ServerEvent};

use crate::AppState;
use crate::db::User;
use crate::error::AppError;

pub async fn deliver(
    state: &AppState,
    sender: &User,
    to: &str,
    body: &str,
) -> Result<Message, AppError> {
    if body.trim().is_empty() {
        return Err(AppError::BadRequest("message is empty".into()));
    }
    if body.chars().count() > MAX_BODY_CHARS {
        return Err(AppError::BadRequest(format!(
            "message exceeds {MAX_BODY_CHARS} characters"
        )));
    }
    let recipient = state
        .db
        .user_by_name(to)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("no such user: {to}")))?;

    let message = state.db.insert_message(sender, &recipient, body).await?;
    let event = ServerEvent::Message(message.clone());
    state.hub.send(recipient.id, &event);
    if recipient.id != sender.id {
        state.hub.send(sender.id, &event);
    }
    Ok(message)
}
