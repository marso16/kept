//! Contact requests. Nobody can browse users: you find someone by their exact
//! handle ("name.1234") or their invite link, and you can only message people
//! who accepted you. Declines and blocks are never revealed to the other person.

use std::time::Duration;

use proto::{RequestOutcome, RequestResult, ServerEvent};

use crate::AppState;
use crate::db::User;
use crate::error::AppError;
use crate::push::{self, Notification};

const HOUR: Duration = Duration::from_secs(3600);
/// Handle lookups per user per hour, found or not, so handles cannot be guessed by brute force.
const LOOKUPS_PER_HOUR: usize = 20;

pub fn format_handle(username: &str, discriminator: i16) -> String {
    format!("{username}.{discriminator:04}")
}

/// Parses "name.1234" (a leading "@" is allowed).
pub fn parse_handle(handle: &str) -> Option<(&str, i16)> {
    let handle = handle.trim().trim_start_matches('@');
    let (name, digits) = handle.rsplit_once('.')?;
    if name.is_empty() || digits.len() != 4 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some((name, digits.parse().ok()?))
}

fn limit(state: &AppState, me: &User) -> Result<(), AppError> {
    let key = format!("lookup:{}", me.id);
    if state.limiter.hit(&key, LOOKUPS_PER_HOUR, HOUR) {
        Ok(())
    } else {
        Err(AppError::TooManyRequests)
    }
}

fn notify(state: &AppState, user_id: i64, event: ServerEvent) {
    state.hub.send(user_id, &event);
}

pub async fn request_by_handle(
    state: &AppState,
    me: &User,
    handle: &str,
) -> Result<RequestResult, AppError> {
    limit(state, me)?;
    let (name, discriminator) = parse_handle(handle)
        .ok_or_else(|| AppError::BadRequest("a handle looks like name.1234".into()))?;
    let target = state
        .db
        .user_by_handle(name, discriminator)
        .await?
        .ok_or_else(|| AppError::NotFound("no one has that handle".into()))?;
    request(state, me, &target).await
}

async fn request(state: &AppState, me: &User, target: &User) -> Result<RequestResult, AppError> {
    if target.id == me.id {
        return Err(AppError::BadRequest("that is your own handle".into()));
    }
    let pending = Ok(RequestResult {
        username: target.username.clone(),
        outcome: RequestOutcome::Pending,
    });
    let Some(row) = state.db.contact_between(me.id, target.id).await? else {
        return send_fresh_request(state, me, target).await;
    };
    let they_asked = row.requester_id == target.id;
    match row.status.as_str() {
        "accepted" => Err(AppError::Conflict("you are already contacts".into())),
        // They asked first, so asking back means yes.
        "pending" if they_asked => connect(state, me, target).await,
        "pending" => pending,
        // You declined them earlier and changed your mind: this is your request now.
        "declined" if they_asked => send_fresh_request(state, me, target).await,
        // They declined you; keep that private and keep looking pending.
        "declined" => pending,
        "blocked" if row.blocked_by == Some(me.id) => {
            Err(AppError::Conflict("unblock this person first".into()))
        }
        // They blocked you; same as above, never reveal it.
        _ => pending,
    }
}

async fn send_fresh_request(
    state: &AppState,
    me: &User,
    target: &User,
) -> Result<RequestResult, AppError> {
    state
        .db
        .put_contact(me.id, target.id, "pending", None)
        .await?;
    notify(
        state,
        target.id,
        ServerEvent::ContactRequest {
            from: me.username.clone(),
        },
    );
    notify(state, me.id, ServerEvent::ContactsChanged);
    // A request waits in Contacts anyway, so quiet time simply skips this one.
    let quiet = crate::calm::quiet_now(state, target.id).await;
    push::notify(
        state,
        if quiet { Vec::new() } else { vec![target.id] },
        Notification {
            title: "New contact request".into(),
            body: format!("{} wants to connect with you", me.username),
            tag: "contacts".into(),
            url: "/?panel=contacts".into(),
        },
    );
    Ok(RequestResult {
        username: target.username.clone(),
        outcome: RequestOutcome::Pending,
    })
}

async fn connect(state: &AppState, me: &User, other: &User) -> Result<RequestResult, AppError> {
    state
        .db
        .put_contact(other.id, me.id, "accepted", None)
        .await?;
    notify(
        state,
        other.id,
        ServerEvent::ContactAccepted {
            username: me.username.clone(),
        },
    );
    notify(
        state,
        me.id,
        ServerEvent::ContactAccepted {
            username: other.username.clone(),
        },
    );
    push::notify(
        state,
        vec![other.id],
        Notification {
            title: me.username.clone(),
            body: format!("You and {} are now contacts", me.username),
            tag: "contacts".into(),
            url: "/?panel=contacts".into(),
        },
    );
    Ok(RequestResult {
        username: other.username.clone(),
        outcome: RequestOutcome::Accepted,
    })
}

/// The owner of an invite link already said yes by sharing it.
pub async fn accept_invite(
    state: &AppState,
    me: &User,
    code: &str,
) -> Result<RequestResult, AppError> {
    let owner = invite_owner(state, me, code).await?;
    if owner.id == me.id {
        return Err(AppError::BadRequest("that is your own invite link".into()));
    }
    let row = state.db.contact_between(me.id, owner.id).await?;
    match row {
        Some(row) if row.status == "accepted" => Ok(RequestResult {
            username: owner.username,
            outcome: RequestOutcome::Accepted,
        }),
        Some(row) if row.status == "blocked" && row.blocked_by == Some(me.id) => {
            Err(AppError::Conflict("unblock this person first".into()))
        }
        // The owner blocked you: look like a normal pending request.
        Some(row) if row.status == "blocked" => Ok(RequestResult {
            username: owner.username,
            outcome: RequestOutcome::Pending,
        }),
        _ => connect(state, me, &owner).await,
    }
}

pub async fn invite_owner(state: &AppState, me: &User, code: &str) -> Result<User, AppError> {
    limit(state, me)?;
    state
        .db
        .user_by_invite_code(code)
        .await?
        .ok_or_else(|| AppError::NotFound("this invite link is invalid or was replaced".into()))
}

/// Looks up the other side of an existing relationship by username.
async fn other(state: &AppState, username: &str) -> Result<User, AppError> {
    state
        .db
        .user_by_name(username)
        .await?
        .ok_or_else(|| AppError::NotFound("no such request or contact".into()))
}

pub async fn accept(state: &AppState, me: &User, username: &str) -> Result<(), AppError> {
    let requester = other(state, username).await?;
    match state.db.contact_between(me.id, requester.id).await? {
        Some(row) if row.status == "pending" && row.addressee_id == me.id => {
            connect(state, me, &requester).await?;
            Ok(())
        }
        _ => Err(AppError::NotFound("no such request".into())),
    }
}

/// The requester is not told; their request just stays "pending" for them.
pub async fn decline(state: &AppState, me: &User, username: &str) -> Result<(), AppError> {
    let requester = other(state, username).await?;
    match state.db.contact_between(me.id, requester.id).await? {
        Some(row) if row.status == "pending" && row.addressee_id == me.id => {
            state
                .db
                .set_contact_status(me.id, requester.id, "declined")
                .await?;
            notify(state, me.id, ServerEvent::ContactsChanged);
            Ok(())
        }
        _ => Err(AppError::NotFound("no such request".into())),
    }
}

/// Removes a contact, or cancels a request you sent.
pub async fn remove(state: &AppState, me: &User, username: &str) -> Result<(), AppError> {
    let peer = other(state, username).await?;
    let row = state.db.contact_between(me.id, peer.id).await?;
    let notify_peer = match &row {
        Some(r) if r.status == "accepted" => true,
        Some(r) if r.status == "pending" && r.requester_id == me.id => true,
        // A request they declined: cancelling it is silent too.
        Some(r) if r.status == "declined" && r.requester_id == me.id => false,
        _ => return Err(AppError::NotFound("no such request or contact".into())),
    };
    state.db.delete_contact(me.id, peer.id).await?;
    notify(state, me.id, ServerEvent::ContactsChanged);
    if notify_peer {
        notify(state, peer.id, ServerEvent::ContactsChanged);
    }
    Ok(())
}

/// Blocking ends any contact or request and stops new ones. The blocked person is not told.
pub async fn block(state: &AppState, me: &User, username: &str) -> Result<(), AppError> {
    let peer = other(state, username).await?;
    if peer.id == me.id {
        return Err(AppError::BadRequest("you cannot block yourself".into()));
    }
    state
        .db
        .put_contact(me.id, peer.id, "blocked", Some(me.id))
        .await?;
    notify(state, me.id, ServerEvent::ContactsChanged);
    Ok(())
}

pub async fn unblock(state: &AppState, me: &User, username: &str) -> Result<(), AppError> {
    let peer = other(state, username).await?;
    match state.db.contact_between(me.id, peer.id).await? {
        Some(row) if row.blocked_by == Some(me.id) => {
            state.db.delete_contact(me.id, peer.id).await?;
            notify(state, me.id, ServerEvent::ContactsChanged);
            Ok(())
        }
        _ => Err(AppError::NotFound(
            "you have not blocked this person".into(),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_round_trip() {
        assert_eq!(format_handle("alice", 42), "alice.0042");
        assert_eq!(parse_handle("alice.0042"), Some(("alice", 42)));
        assert_eq!(parse_handle(" @alice.0042 "), Some(("alice", 42)));
        assert_eq!(parse_handle("alice"), None);
        assert_eq!(parse_handle("alice.42"), None);
        assert_eq!(parse_handle("alice.12a4"), None);
        assert_eq!(parse_handle(".1234"), None);
    }
}
