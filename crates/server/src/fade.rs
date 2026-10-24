//! Keep or fade. A chat can let new messages fade after a chosen time; anyone
//! in it can Keep a message, which puts it on the chat's shelf and stops it
//! from fading. Faded messages are deleted for real, files included.

use std::collections::HashMap;

use proto::{Conversation, ConversationKind, FADE_CHOICES, Message, Role, ServerEvent};

use crate::AppState;
use crate::attachments::delete_files;
use crate::chat::broadcast_update;
use crate::conversations::{announce, membership, summary};
use crate::db::User;
use crate::error::AppError;

/// Messages deleted per database round trip while fading.
const BATCH: i64 = 500;

/// In a direct chat either person may change it; in a group, the owner.
pub async fn set_fade(
    state: &AppState,
    me: &User,
    conversation_id: i64,
    seconds: Option<i32>,
) -> Result<Conversation, AppError> {
    let membership = membership(state, me, conversation_id).await?;
    if membership.kind == ConversationKind::Group && membership.role != Role::Owner {
        return Err(AppError::Forbidden(
            "only the group owner can change fading".into(),
        ));
    }
    if seconds.is_some_and(|s| !FADE_CHOICES.contains(&s)) {
        return Err(AppError::BadRequest(
            "messages can fade after an hour, a day, a week or a month".into(),
        ));
    }
    state.db.set_fade(conversation_id, seconds, me.id).await?;
    announce(state, conversation_id).await?;
    summary(state, me, conversation_id).await
}

/// Anyone in the chat can keep any message (not a deleted one), or unkeep it;
/// an unkept message fades on its original schedule again.
pub async fn keep(state: &AppState, me: &User, id: i64, keep: bool) -> Result<Message, AppError> {
    let not_found = || AppError::NotFound("no such message".into());
    let meta = state.db.message_meta(id).await?.ok_or_else(not_found)?;
    if meta.deleted {
        return Err(not_found());
    }
    membership(state, me, meta.conversation_id)
        .await
        .map_err(|_| not_found())?;
    state.db.set_kept(id, keep.then_some(me.id)).await?;
    broadcast_update(state, &meta, id).await
}

pub async fn shelf(
    state: &AppState,
    me: &User,
    conversation_id: i64,
) -> Result<Vec<Message>, AppError> {
    membership(state, me, conversation_id).await?;
    Ok(state.db.kept_messages(conversation_id).await?)
}

/// Deletes every message whose time is up, and tells the members of each chat.
pub async fn sweep(state: &AppState) -> Result<(), AppError> {
    loop {
        let faded = state.db.take_faded(BATCH).await?;
        let count = faded.messages.len() as i64;
        delete_files(state, faded.files);
        let mut by_chat: HashMap<i64, Vec<i64>> = HashMap::new();
        for (conversation_id, id) in faded.messages {
            by_chat.entry(conversation_id).or_default().push(id);
        }
        for (conversation_id, ids) in by_chat {
            let event = ServerEvent::MessagesFaded {
                conversation_id,
                ids,
            };
            for member in state.db.member_ids(conversation_id).await? {
                state.hub.send(member, &event);
            }
            // The last message in the list may have changed.
            announce(state, conversation_id).await?;
        }
        if count < BATCH {
            return Ok(());
        }
    }
}
