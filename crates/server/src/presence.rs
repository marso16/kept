//! Online status and last seen, shared only between contacts who both allow it.

use proto::{Presence, ServerEvent};

use crate::AppState;
use crate::db::User;

async fn announce(state: &AppState, user: &User, presence: Presence) -> sqlx::Result<()> {
    let event = ServerEvent::Presence {
        username: user.username.clone(),
        presence: Some(presence),
    };
    for contact in state.db.presence_audience(user.id).await? {
        state.hub.send(contact, &event);
    }
    Ok(())
}

pub async fn came_online(state: &AppState, user: &User) -> sqlx::Result<()> {
    announce(
        state,
        user,
        Presence {
            online: true,
            last_seen: None,
        },
    )
    .await
}

pub async fn went_offline(state: &AppState, user: &User) -> sqlx::Result<()> {
    let last_seen = state.db.touch_last_seen(user.id).await?;
    announce(
        state,
        user,
        Presence {
            online: false,
            last_seen: Some(last_seen),
        },
    )
    .await
}

/// Turning presence on or off changes what both sides may see, so every
/// contact refetches their list (which applies the rules).
pub async fn set_visible(state: &AppState, user: &User, show: bool) -> sqlx::Result<()> {
    state.db.set_show_presence(user.id, show).await?;
    state.hub.send(user.id, &ServerEvent::ContactsChanged);
    for contact in state.db.contact_ids(user.id).await? {
        state.hub.send(contact, &ServerEvent::ContactsChanged);
    }
    Ok(())
}
