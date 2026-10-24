use proto::{
    ConversationKind, EDIT_WINDOW_MS, MAX_ATTACHMENTS_PER_MESSAGE, MAX_BODY_CHARS, Message,
    ServerEvent,
};

use crate::AppState;
use crate::attachments::delete_files;
use crate::conversations::membership;
use crate::db::{MessageMeta, User, now_millis};
use crate::error::AppError;
use crate::push::{self, Notification};

/// A message needs text, unless it carries files.
fn check_body(body: &str, has_files: bool) -> Result<(), AppError> {
    if body.trim().is_empty() && !has_files {
        return Err(AppError::BadRequest("message is empty".into()));
    }
    if body.chars().count() > MAX_BODY_CHARS {
        return Err(AppError::BadRequest(format!(
            "message exceeds {MAX_BODY_CHARS} characters"
        )));
    }
    Ok(())
}

/// You may write in a conversation you belong to; in a direct chat the other
/// person must also still be your contact (so blocking and removing work).
pub(crate) async fn can_write(
    state: &AppState,
    me: &User,
    conversation_id: i64,
) -> Result<Vec<i64>, AppError> {
    let membership = membership(state, me, conversation_id).await?;
    let members = state.db.member_ids(conversation_id).await?;
    if membership.kind == ConversationKind::Direct {
        let other = members.iter().copied().find(|&id| id != me.id);
        let ok = match other {
            Some(other) => state.db.are_contacts(me.id, other).await?,
            None => false,
        };
        if !ok {
            return Err(AppError::Forbidden(
                "you can only message your contacts".into(),
            ));
        }
    }
    Ok(members)
}

fn send_all(state: &AppState, members: &[i64], event: &ServerEvent) {
    for &member in members {
        state.hub.send(member, event);
    }
}

pub async fn deliver(
    state: &AppState,
    sender: &User,
    conversation_id: i64,
    body: &str,
    reply_to: Option<i64>,
    attachments: &[i64],
) -> Result<Message, AppError> {
    let mut attachments = attachments.to_vec();
    attachments.sort_unstable();
    attachments.dedup();
    if attachments.len() > MAX_ATTACHMENTS_PER_MESSAGE {
        return Err(AppError::BadRequest(format!(
            "a message can carry at most {MAX_ATTACHMENTS_PER_MESSAGE} files"
        )));
    }
    check_body(body, !attachments.is_empty())?;
    let members = can_write(state, sender, conversation_id).await?;
    if let Some(id) = reply_to {
        let quoted = state.db.message_meta(id).await?;
        if !quoted.is_some_and(|q| q.conversation_id == conversation_id) {
            return Err(AppError::BadRequest(
                "you can only reply to a message in this conversation".into(),
            ));
        }
    }
    let message = state
        .db
        .insert_message(conversation_id, sender, body, reply_to, &attachments)
        .await?
        .ok_or_else(|| {
            AppError::BadRequest(
                "those files cannot be sent: upload them to this chat first".into(),
            )
        })?;
    send_all(state, &members, &ServerEvent::Message(message.clone()));
    notify_members(state, sender, &members, &message).await;
    Ok(message)
}

/// Push notification for everyone else in the conversation.
async fn notify_members(state: &AppState, sender: &User, members: &[i64], message: &Message) {
    let others: Vec<i64> = members
        .iter()
        .copied()
        .filter(|&id| id != sender.id)
        .collect();
    if others.is_empty() || state.push.is_none() {
        return;
    }
    let text = if message.body.trim().is_empty() {
        describe_files(message)
    } else {
        push::preview(&message.body)
    };
    // Groups show their name as the title; direct chats show the sender.
    let group = state
        .db
        .conversation_title(message.conversation_id)
        .await
        .ok()
        .flatten();
    let (title, body) = match group {
        Some(title) => (title, format!("{}: {text}", sender.username)),
        None => (sender.username.clone(), text),
    };
    // Quiet recipients get a summary later instead (unless the sender breaks through).
    let notify_now =
        crate::calm::filter_push(state, &others, sender.id, message.conversation_id).await;
    push::notify(
        state,
        notify_now,
        Notification {
            title,
            body,
            tag: format!("conv-{}", message.conversation_id),
            url: format!("/?c={}", message.conversation_id),
        },
    );
}

fn describe_files(message: &Message) -> String {
    if let [file] = message.attachments.as_slice()
        && let Some(voice) = &file.voice
    {
        let seconds = (voice.duration_ms + 500) / 1000;
        return format!("Voice message {}:{:02}", seconds / 60, seconds % 60);
    }
    let count = message.attachments.len();
    let images = message.attachments.iter().filter(|a| a.has_thumb).count();
    match (count, images == count) {
        (1, true) => "Photo".into(),
        (n, true) => format!("{n} photos"),
        (1, false) => "File".into(),
        (n, false) => format!("{n} files"),
    }
}

/// Your own message, not yet deleted, in a conversation you are still in.
async fn own_message(state: &AppState, me: &User, id: i64) -> Result<MessageMeta, AppError> {
    let not_found = || AppError::NotFound("no such message of yours".into());
    let meta = state.db.message_meta(id).await?.ok_or_else(not_found)?;
    if meta.sender_id != me.id || meta.deleted {
        return Err(not_found());
    }
    membership(state, me, meta.conversation_id)
        .await
        .map_err(|_| not_found())?;
    Ok(meta)
}

pub(crate) async fn broadcast_update(
    state: &AppState,
    meta: &MessageMeta,
    id: i64,
) -> Result<Message, AppError> {
    let message = state
        .db
        .message(id)
        .await?
        .ok_or_else(|| AppError::NotFound("no such message".into()))?;
    let members = state.db.member_ids(meta.conversation_id).await?;
    send_all(
        state,
        &members,
        &ServerEvent::MessageUpdated(message.clone()),
    );
    Ok(message)
}

pub async fn edit(state: &AppState, me: &User, id: i64, body: &str) -> Result<Message, AppError> {
    let meta = own_message(state, me, id).await?;
    // Clearing the text is fine only if the message still has files.
    let has_files = state
        .db
        .message(id)
        .await?
        .is_some_and(|m| !m.attachments.is_empty());
    check_body(body, has_files)?;
    if now_millis() - meta.sent_at > EDIT_WINDOW_MS {
        return Err(AppError::Forbidden(
            "messages can only be edited for 15 minutes".into(),
        ));
    }
    can_write(state, me, meta.conversation_id).await?;
    state.db.edit_message(id, body).await?;
    broadcast_update(state, &meta, id).await
}

/// Deletes for everyone, at any time.
pub async fn delete(state: &AppState, me: &User, id: i64) -> Result<Message, AppError> {
    let meta = own_message(state, me, id).await?;
    state.db.delete_message(id).await?;
    delete_files(state, state.db.take_message_files(id).await?);
    broadcast_update(state, &meta, id).await
}

/// Records how far `me` has read and tells every member: my other devices
/// clear unread, everyone else gets a read receipt.
pub async fn mark_read(
    state: &AppState,
    me: &User,
    conversation_id: i64,
    up_to: i64,
) -> Result<(), AppError> {
    membership(state, me, conversation_id).await?;
    if let Some(last_read_id) = state.db.mark_read(conversation_id, me.id, up_to).await? {
        // My other devices always hear it; others only when both share receipts.
        let mut audience = state.db.receipt_audience(conversation_id, me.id).await?;
        audience.push(me.id);
        let event = ServerEvent::Read {
            conversation_id,
            reader: me.username.clone(),
            last_read_id,
        };
        send_all(state, &audience, &event);
    }
    Ok(())
}

pub async fn typing(state: &AppState, me: &User, conversation_id: i64) -> Result<(), AppError> {
    let members = can_write(state, me, conversation_id).await?;
    let event = ServerEvent::Typing {
        conversation_id,
        from: me.username.clone(),
    };
    for member in members.into_iter().filter(|&id| id != me.id) {
        state.hub.send(member, &event);
    }
    Ok(())
}

/// A single emoji (including joined ones such as families or flags), not text.
fn valid_emoji(emoji: &str) -> bool {
    let chars = emoji.chars().count();
    (1..=10).contains(&chars)
        && emoji.len() <= 40
        && !emoji.is_ascii()
        && !emoji
            .chars()
            .any(|c| c.is_alphanumeric() || c.is_whitespace() || c.is_control())
}

/// Sets your reaction. Reacting with the emoji you already used removes it;
/// a different one replaces it. Everyone in the chat sees the change.
pub async fn react(
    state: &AppState,
    me: &User,
    id: i64,
    emoji: Option<&str>,
) -> Result<Message, AppError> {
    let not_found = || AppError::NotFound("no such message".into());
    let meta = state.db.message_meta(id).await?.ok_or_else(not_found)?;
    if meta.deleted {
        return Err(not_found());
    }
    can_write(state, me, meta.conversation_id)
        .await
        .map_err(|e| match e {
            AppError::NotFound(_) => not_found(),
            other => other,
        })?;
    let current = state.db.reaction_of(id, me.id).await?;
    match emoji.map(str::trim) {
        Some(emoji) if current.as_deref() != Some(emoji) => {
            if !valid_emoji(emoji) {
                return Err(AppError::BadRequest("react with a single emoji".into()));
            }
            state.db.set_reaction(id, me.id, emoji).await?;
        }
        _ => state.db.remove_reaction(id, me.id).await?,
    }
    broadcast_update(state, &meta, id).await
}

#[cfg(test)]
mod tests {
    use super::valid_emoji;

    #[test]
    fn reactions_must_be_emoji() {
        for ok in ["👍", "❤️", "👨‍👩‍👧", "🇱🇧", "🙏🏽"] {
            assert!(valid_emoji(ok), "{ok}");
        }
        for bad in ["", "a", "lol", "👍 nice", "<b>", "\u{0007}"] {
            assert!(!valid_emoji(bad), "{bad:?}");
        }
    }
}
