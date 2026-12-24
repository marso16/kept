//! Profile pictures for people and groups. Uploads are turned into a small
//! square JPEG; the original is never kept.

use std::time::Duration;

use proto::{ConversationKind, MAX_AVATAR_UPLOAD_BYTES, Role, ServerEvent};

use crate::AppState;
use crate::attachments::DECODES;
use crate::conversations::{announce, membership};
use crate::db::{AvatarImage, User};
use crate::error::AppError;
use crate::thumbs;

const CHANGES_PER_HOUR: usize = 20;

/// Makes the stored pictures (small and full-screen) from an upload.
async fn process(
    state: &AppState,
    me: &User,
    bytes: Vec<u8>,
) -> Result<(Vec<u8>, Vec<u8>), AppError> {
    if bytes.len() > MAX_AVATAR_UPLOAD_BYTES {
        return Err(AppError::BadRequest(
            "that picture is too large (10 MB at most)".into(),
        ));
    }
    if !state.limiter.hit(
        &format!("avatar:{}", me.id),
        CHANGES_PER_HOUR,
        Duration::from_secs(3600),
    ) {
        return Err(AppError::TooManyRequests);
    }
    let _turn = DECODES
        .acquire()
        .await
        .map_err(|_| AppError::Unavailable("the server is shutting down".into()))?;
    tokio::task::spawn_blocking(move || thumbs::avatar(&bytes))
        .await?
        .ok_or_else(|| AppError::BadRequest("use a JPEG, PNG, GIF or WebP picture".into()))
}

/// Everyone who shows my picture refreshes: contacts and the people in my chats.
async fn spread(state: &AppState, me: &User) -> Result<(), AppError> {
    for contact in state.db.contact_ids(me.id).await? {
        state.hub.send(contact, &ServerEvent::ContactsChanged);
    }
    state.hub.send(me.id, &ServerEvent::ContactsChanged);
    for id in state.db.conversation_ids(me.id).await? {
        announce(state, id).await?;
    }
    Ok(())
}

/// Sets my picture, or with None removes it.
pub async fn set_mine(state: &AppState, me: &User, bytes: Option<Vec<u8>>) -> Result<(), AppError> {
    let jpeg = match bytes {
        Some(bytes) => Some(process(state, me, bytes).await?),
        None => None,
    };
    state
        .db
        .set_user_avatar(
            me.id,
            jpeg.as_ref().map(|(s, l)| (s.as_slice(), l.as_slice())),
        )
        .await?;
    spread(state, me).await
}

/// The group owner sets the group's picture, like its name.
pub async fn set_group(
    state: &AppState,
    me: &User,
    conversation_id: i64,
    bytes: Option<Vec<u8>>,
) -> Result<(), AppError> {
    let membership = membership(state, me, conversation_id).await?;
    if membership.kind != ConversationKind::Group {
        return Err(AppError::BadRequest(
            "only groups have their own picture".into(),
        ));
    }
    if membership.role != Role::Owner {
        return Err(AppError::Forbidden(
            "only the group owner can change its picture".into(),
        ));
    }
    let jpeg = match bytes {
        Some(bytes) => Some(process(state, me, bytes).await?),
        None => None,
    };
    state
        .db
        .set_group_avatar(
            conversation_id,
            jpeg.as_ref().map(|(s, l)| (s.as_slice(), l.as_slice())),
        )
        .await?;
    announce(state, conversation_id).await
}

fn none() -> AppError {
    AppError::NotFound("no picture".into())
}

/// Someone's picture, if `me` may see it; otherwise the same "no picture".
pub async fn user(
    state: &AppState,
    me: &User,
    username: &str,
    large: bool,
) -> Result<AvatarImage, AppError> {
    let owner = state.db.user_by_name(username).await?.ok_or_else(none)?;
    if !state.db.can_see_avatar(me.id, owner.id).await? {
        return Err(none());
    }
    state
        .db
        .user_avatar(owner.id, large)
        .await?
        .ok_or_else(none)
}

pub async fn group(
    state: &AppState,
    me: &User,
    conversation_id: i64,
    large: bool,
) -> Result<AvatarImage, AppError> {
    membership(state, me, conversation_id)
        .await
        .map_err(|_| none())?;
    state
        .db
        .group_avatar(conversation_id, large)
        .await?
        .ok_or_else(none)
}

/// Longest "about" line and group description.
const MAX_ABOUT: usize = 140;
const MAX_DESCRIPTION: usize = 300;

fn tidy(text: &str, max: usize, what: &str) -> Result<Option<String>, AppError> {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() > max {
        return Err(AppError::BadRequest(format!(
            "{what} is longer than {max} characters"
        )));
    }
    Ok((!text.is_empty()).then_some(text))
}

/// A short line about me, shown with my picture to people who can see it.
pub async fn set_about(state: &AppState, me: &User, about: &str) -> Result<(), AppError> {
    let about = tidy(about, MAX_ABOUT, "your about line")?;
    state.db.set_about(me.id, about.as_deref()).await?;
    spread(state, me).await
}

/// The group owner describes the group, like its name.
pub async fn set_description(
    state: &AppState,
    me: &User,
    conversation_id: i64,
    text: &str,
) -> Result<(), AppError> {
    let membership = membership(state, me, conversation_id).await?;
    if membership.kind != ConversationKind::Group || membership.role != Role::Owner {
        return Err(AppError::Forbidden(
            "only the group owner can change its description".into(),
        ));
    }
    let text = tidy(text, MAX_DESCRIPTION, "the description")?;
    state
        .db
        .set_description(conversation_id, text.as_deref())
        .await?;
    announce(state, conversation_id).await
}
