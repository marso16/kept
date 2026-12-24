//! Password changes, signing out other devices, deleting an account and
//! exporting everything the user can see.

use std::time::Duration;

use proto::{ContactList, Conversation, Message, Profile, ServerEvent};
use serde::Serialize;

use crate::AppState;
use crate::attachments::delete_files;
use crate::auth::{
    AuthUser, LOGIN_FAILURES, LOGIN_WINDOW, check_new_password, hash_password, login_key,
    verify_password,
};
use crate::contacts::format_handle;
use crate::conversations::announce;
use crate::db::{User, now_millis};
use crate::error::AppError;

/// Checks `password` against the account, counting failures like sign-in does.
/// A wrong password is 403, not 401, so the app does not sign the user out.
pub(crate) async fn confirm_password(
    state: &AppState,
    user: &User,
    password: &str,
) -> Result<(), AppError> {
    let key = login_key(&user.username);
    if state.limiter.is_limited(&key, LOGIN_FAILURES, LOGIN_WINDOW) {
        return Err(AppError::TooManyRequests);
    }
    let hash = state.db.password_hash(user.id).await?;
    let password = password.to_owned();
    let ok = tokio::task::spawn_blocking(move || verify_password(&password, &hash)).await?;
    if !ok {
        state.limiter.record(&key);
        return Err(AppError::Forbidden("that password is not right".into()));
    }
    Ok(())
}

/// Changing the password also signs out every other device, in case someone
/// else knew the old one.
/// Accounts with keys also send the private key locked with the new password
/// (`new_box`: salt and box).
pub async fn change_password(
    state: &AppState,
    auth: &AuthUser,
    current: &str,
    new: &str,
    new_box: Option<(&str, &str)>,
) -> Result<(), AppError> {
    check_new_password(new)?;
    confirm_password(state, &auth.user, current).await?;
    let (kdf, ..) = state.db.account_keys(auth.user.id).await?;
    let new = new.to_owned();
    let hash = tokio::task::spawn_blocking(move || hash_password(&new)).await??;
    match (kdf.as_str(), new_box) {
        ("legacy", _) => state.db.set_password(auth.user.id, &hash).await?,
        (_, Some((salt, key_box))) => {
            state
                .db
                .set_password_and_box(auth.user.id, &hash, salt, key_box)
                .await?
        }
        _ => {
            return Err(AppError::BadRequest(
                "update Kept to change this password".into(),
            ));
        }
    }
    sign_out_others(state, auth).await?;
    Ok(())
}

pub async fn other_sessions(state: &AppState, auth: &AuthUser) -> Result<i64, AppError> {
    Ok(state
        .db
        .count_other_sessions(auth.user.id, &auth.token_hash)
        .await?)
}

/// Ends every session except this one; their open tabs are told right away.
pub async fn sign_out_others(state: &AppState, auth: &AuthUser) -> Result<(), AppError> {
    state
        .db
        .delete_other_sessions(auth.user.id, &auth.token_hash)
        .await?;
    state.hub.sign_out(auth.user.id, Some(&auth.token_hash));
    Ok(())
}

/// Deletes the account for good: messages, files, contacts and direct chats.
/// Groups are left properly first, so another member takes over ownership.
pub async fn delete_account(
    state: &AppState,
    auth: &AuthUser,
    password: &str,
) -> Result<(), AppError> {
    let user = &auth.user;
    confirm_password(state, user, password).await?;
    let footprint = state.db.account_footprint(user.id).await?;

    let mut files = footprint.files;
    let mut groups_left = Vec::new();
    for group in footprint.groups {
        let group_files = state.db.conversation_files(group).await?;
        state.db.remove_member(group, user.id).await?;
        if state.db.member_ids(group).await?.is_empty() {
            files.extend(group_files);
        } else {
            groups_left.push(group);
        }
    }
    state.db.delete_account(user.id).await?;
    delete_files(state, files);

    for group in groups_left {
        announce(state, group).await?;
    }
    for (conversation, partner) in footprint.direct {
        state.hub.send(
            partner,
            &ServerEvent::ConversationRemoved { id: conversation },
        );
    }
    for contact in footprint.contacts {
        state.hub.send(contact, &ServerEvent::ContactsChanged);
    }
    state.hub.sign_out(user.id, None);
    tracing::info!(username = %user.username, "account deleted");
    Ok(())
}

#[derive(Serialize)]
struct Export {
    exported_at: i64,
    profile: Profile,
    contacts: ContactList,
    conversations: Vec<ExportedConversation>,
    note: &'static str,
}

#[derive(Serialize)]
struct ExportedConversation {
    #[serde(flatten)]
    conversation: Conversation,
    messages: Vec<Message>,
}

const EXPORTS_PER_HOUR: usize = 5;

/// Everything the user can see, as pretty JSON.
pub async fn export(state: &AppState, user: &User) -> Result<Vec<u8>, AppError> {
    let key = format!("export:{}", user.id);
    if !state
        .limiter
        .hit(&key, EXPORTS_PER_HOUR, Duration::from_secs(3600))
    {
        return Err(AppError::TooManyRequests);
    }
    let (discriminator, invite_code, show_presence, show_read_receipts) =
        state.db.profile_fields(user.id).await?;
    let contacts = state.db.contact_list(user.id, |_| false).await?;
    let mut conversations = Vec::new();
    for conversation in state.db.conversations(user, None).await? {
        let messages = state.db.history(conversation.id, None, u32::MAX).await?;
        conversations.push(ExportedConversation {
            conversation,
            messages,
        });
    }
    let export = Export {
        exported_at: now_millis(),
        profile: Profile {
            handle: format_handle(&user.username, discriminator),
            username: user.username.clone(),
            invite_code,
            show_presence,
            is_admin: crate::reports::is_admin(state, user),
            show_read_receipts,
            avatar: state.db.avatar_version(user.id).await?,
            about: state.db.about(user.id).await?,
        },
        contacts,
        conversations,
        note: "Times are Unix milliseconds. Files are listed by name and size; download them from the app.",
    };
    Ok(serde_json::to_vec_pretty(&export).map_err(anyhow::Error::from)?)
}
