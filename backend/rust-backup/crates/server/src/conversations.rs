//! Direct chats and groups. Every action checks membership first, and a
//! conversation you are not in looks the same as one that does not exist.

use proto::{Conversation, ConversationKind, MAX_GROUP_MEMBERS, Role, ServerEvent};

use crate::AppState;
use crate::attachments::delete_files;
use crate::db::{Membership, User};
use crate::error::AppError;

fn not_found() -> AppError {
    AppError::NotFound("no such conversation".into())
}

pub async fn membership(state: &AppState, me: &User, id: i64) -> Result<Membership, AppError> {
    state.db.membership(id, me.id).await?.ok_or_else(not_found)
}

pub async fn summary(state: &AppState, me: &User, id: i64) -> Result<Conversation, AppError> {
    state
        .db
        .conversations(me, Some(id))
        .await?
        .pop()
        .ok_or_else(not_found)
}

/// Tells every member to refetch the conversation.
pub async fn announce(state: &AppState, id: i64) -> Result<(), AppError> {
    let event = ServerEvent::ConversationChanged { id };
    for member in state.db.member_ids(id).await? {
        state.hub.send(member, &event);
    }
    Ok(())
}

/// A contact, by username; the same error otherwise so this cannot probe names.
async fn contact(state: &AppState, me: &User, username: &str) -> Result<User, AppError> {
    let not_contact = || AppError::Forbidden(format!("{username} is not one of your contacts"));
    let user = state
        .db
        .user_by_name(username)
        .await?
        .ok_or_else(not_contact)?;
    if !state.db.are_contacts(me.id, user.id).await? {
        return Err(not_contact());
    }
    Ok(user)
}

/// A contact who also allows you to add them to groups.
async fn addable(state: &AppState, me: &User, username: &str) -> Result<User, AppError> {
    let user = contact(state, me, username).await?;
    if !state.db.boundaries(user.id, me.id).await?.groups {
        return Err(AppError::Forbidden(format!(
            "{username} prefers not to be added to groups"
        )));
    }
    Ok(user)
}

pub async fn open_direct(
    state: &AppState,
    me: &User,
    username: &str,
) -> Result<Conversation, AppError> {
    let other = contact(state, me, username).await?;
    let id = state.db.direct_conversation(me.id, other.id).await?;
    summary(state, me, id).await
}

fn clean_title(title: &str) -> Result<String, AppError> {
    let title = title.trim();
    if title.is_empty() || title.chars().count() > 64 {
        return Err(AppError::BadRequest(
            "a group name needs 1 to 64 characters".into(),
        ));
    }
    Ok(title.to_owned())
}

/// Groups can only include your own contacts, so nobody is added by a
/// stranger, and only those who allow you to add them.
pub async fn create_group(
    state: &AppState,
    me: &User,
    title: &str,
    usernames: &[String],
) -> Result<Conversation, AppError> {
    let title = clean_title(title)?;
    if usernames.is_empty() {
        return Err(AppError::BadRequest("add at least one contact".into()));
    }
    if usernames.len() + 1 > MAX_GROUP_MEMBERS {
        return Err(AppError::BadRequest(format!(
            "a group can have at most {MAX_GROUP_MEMBERS} people"
        )));
    }
    let mut ids = Vec::with_capacity(usernames.len());
    for name in usernames {
        ids.push(addable(state, me, name).await?.id);
    }
    let id = state.db.create_group(me.id, &title, &ids).await?;
    announce(state, id).await?;
    summary(state, me, id).await
}

async fn owned_group(state: &AppState, me: &User, id: i64) -> Result<(), AppError> {
    let membership = membership(state, me, id).await?;
    if membership.kind != ConversationKind::Group {
        return Err(AppError::BadRequest("this is not a group".into()));
    }
    if membership.role != Role::Owner {
        return Err(AppError::Forbidden(
            "only the group owner can do that".into(),
        ));
    }
    Ok(())
}

pub async fn rename(
    state: &AppState,
    me: &User,
    id: i64,
    title: &str,
) -> Result<Conversation, AppError> {
    owned_group(state, me, id).await?;
    state.db.rename_group(id, &clean_title(title)?).await?;
    announce(state, id).await?;
    summary(state, me, id).await
}

pub async fn add_member(
    state: &AppState,
    me: &User,
    id: i64,
    username: &str,
) -> Result<Conversation, AppError> {
    owned_group(state, me, id).await?;
    let user = addable(state, me, username).await?;
    if state.db.member_ids(id).await?.len() >= MAX_GROUP_MEMBERS {
        return Err(AppError::BadRequest("this group is full".into()));
    }
    if !state.db.add_member(id, user.id).await? {
        return Err(AppError::Conflict(format!(
            "{username} is already in the group"
        )));
    }
    announce(state, id).await?;
    summary(state, me, id).await
}

/// Removing yourself is leaving; removing someone else needs ownership.
pub async fn remove_member(
    state: &AppState,
    me: &User,
    id: i64,
    username: &str,
) -> Result<(), AppError> {
    let leaving = username.eq_ignore_ascii_case(&me.username);
    let membership = membership(state, me, id).await?;
    if membership.kind != ConversationKind::Group {
        return Err(AppError::BadRequest(
            "you cannot leave a direct chat".into(),
        ));
    }
    let target = if leaving {
        me.clone()
    } else {
        owned_group(state, me, id).await?;
        state
            .db
            .user_by_name(username)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("{username} is not in this group")))?
    };
    // If this empties the group it is deleted, so note its files first.
    let files = state.db.conversation_files(id).await?;
    if !state.db.remove_member(id, target.id).await? {
        return Err(AppError::NotFound(format!(
            "{username} is not in this group"
        )));
    }
    state
        .hub
        .send(target.id, &ServerEvent::ConversationRemoved { id });
    if state.db.member_ids(id).await?.is_empty() {
        delete_files(state, files);
        return Ok(());
    }
    announce(state, id).await
}

/// Your own colour for a chat; only your devices see it.
pub async fn set_color(
    state: &AppState,
    me: &User,
    id: i64,
    color: Option<&str>,
) -> Result<Conversation, AppError> {
    membership(state, me, id).await?;
    if color.is_some_and(|c| !proto::CHAT_COLORS.contains(&c)) {
        return Err(AppError::BadRequest("unknown chat colour".into()));
    }
    state.db.set_chat_color(id, me.id, color).await?;
    // My other devices pick it up too.
    state
        .hub
        .send(me.id, &ServerEvent::ConversationChanged { id });
    summary(state, me, id).await
}

/// Deletes a direct chat for both people, files included, and tells their devices.
async fn delete_chat(state: &AppState, id: i64) -> Result<(), AppError> {
    let files = state.db.conversation_files(id).await?;
    let members = state.db.member_ids(id).await?;
    state.db.delete_conversation(id).await?;
    delete_files(state, files);
    for member in members {
        state
            .hub
            .send(member, &ServerEvent::ConversationRemoved { id });
    }
    Ok(())
}

/// Two people stopped being contacts: their direct chat goes, for both.
pub async fn delete_direct(state: &AppState, a: i64, b: i64) -> Result<(), AppError> {
    if let Some(id) = state.db.direct_between(a, b).await? {
        delete_chat(state, id).await?;
    }
    Ok(())
}

/// Hourly: any direct chat whose two people are no longer contacts is deleted.
pub async fn sweep_chats_without_contact(state: &AppState) -> Result<(), AppError> {
    for id in state.db.chats_without_contact().await? {
        delete_chat(state, id).await?;
    }
    Ok(())
}
