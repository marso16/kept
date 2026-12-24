//! Group calls: up to `MAX_GROUP_CALL` people in a group, each connected
//! directly to every other. The server keeps who is in each group's call and
//! passes connection setup between two of them; audio and video never touch
//! it. Whoever joins later connects to everyone already there, so two people
//! never both start the same connection.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use proto::{CallParticipant, ConversationKind, MAX_GROUP_CALL, ServerEvent};

use crate::AppState;
use crate::calm::{Ping, filter_push};
use crate::conversations::membership;
use crate::db::{User, now_millis};
use crate::error::AppError;
use crate::push::{self, Notification};

/// Setup messages are small; this is generous.
const MAX_SIGNAL_BYTES: usize = 32 * 1024;
/// A dropped connection may come back this soon without leaving the call.
const RECONNECT_SECS: u64 = 15;

#[derive(Debug, Clone)]
struct Participant {
    user_id: i64,
    username: String,
    device: String,
    /// The live connection it joined over; when that drops, it leaves.
    conn_id: u64,
}

#[derive(Debug, Clone)]
struct Room {
    participants: Vec<Participant>,
    started_at: i64,
}

impl Room {
    fn event(&self, conversation_id: i64) -> ServerEvent {
        ServerEvent::GroupCall {
            conversation_id,
            participants: self
                .participants
                .iter()
                .map(|p| CallParticipant {
                    username: p.username.clone(),
                    device: p.device.clone(),
                })
                .collect(),
            started_at: self.started_at,
        }
    }
}

#[derive(Default)]
pub struct GroupCalls {
    rooms: Mutex<HashMap<i64, Room>>,
}

impl GroupCalls {
    /// In any group call, on any device.
    pub fn involves(&self, user_id: i64) -> bool {
        self.rooms
            .lock()
            .unwrap()
            .values()
            .any(|r| r.participants.iter().any(|p| p.user_id == user_id))
    }
}

fn valid_device(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Tells every member of the group who is in its call now.
async fn announce(state: &AppState, conversation_id: i64, event: &ServerEvent) {
    match state.db.member_ids(conversation_id).await {
        Ok(members) => {
            for member in members {
                state.hub.send(member, event);
            }
        }
        Err(e) => tracing::warn!("announcing a group call: {e}"),
    }
}

fn ended(conversation_id: i64) -> ServerEvent {
    ServerEvent::GroupCall {
        conversation_id,
        participants: Vec::new(),
        started_at: 0,
    }
}

pub async fn join(
    state: &AppState,
    me: &User,
    conn_id: u64,
    conversation_id: i64,
    device: &str,
) -> Result<(), AppError> {
    if !valid_device(device) {
        return Err(AppError::BadRequest("invalid device id".into()));
    }
    if membership(state, me, conversation_id).await?.kind != ConversationKind::Group {
        return Err(AppError::BadRequest(
            "group calls work in groups; call a contact from your chat".into(),
        ));
    }
    if state.calls.busy(me.id) {
        return Err(AppError::Conflict("you are already in a call".into()));
    }
    let (event, started) = {
        let mut rooms = state.group_calls.rooms.lock().unwrap();
        let elsewhere = rooms.iter().any(|(&id, r)| {
            id != conversation_id && r.participants.iter().any(|p| p.user_id == me.id)
        });
        if elsewhere {
            return Err(AppError::Conflict("you are already in another call".into()));
        }
        let started = !rooms.contains_key(&conversation_id);
        let room = rooms.entry(conversation_id).or_insert_with(|| Room {
            participants: Vec::new(),
            started_at: now_millis(),
        });
        let full = room.participants.len() >= MAX_GROUP_CALL;
        match room.participants.iter_mut().find(|p| p.user_id == me.id) {
            // Back after a reconnect: same place in the call, new connection.
            Some(p) if p.device == device => p.conn_id = conn_id,
            Some(_) => {
                return Err(AppError::Conflict(
                    "you are in this call on another device".into(),
                ));
            }
            None if full => {
                return Err(AppError::BadRequest(format!(
                    "this call is full ({MAX_GROUP_CALL} people at most)"
                )));
            }
            None => room.participants.push(Participant {
                user_id: me.id,
                username: me.username.clone(),
                device: device.to_owned(),
                conn_id,
            }),
        }
        (room.event(conversation_id), started)
    };
    announce(state, conversation_id, &event).await;

    if started {
        // A gentle notice, not a ring: people join if they can.
        let others: Vec<i64> = state
            .db
            .member_ids(conversation_id)
            .await?
            .into_iter()
            .filter(|&id| id != me.id)
            .collect();
        let notify = filter_push(state, &others, me.id, conversation_id, Ping::Call).await;
        let title = state
            .db
            .conversation_title(conversation_id)
            .await?
            .unwrap_or_else(|| "Group".into());
        push::notify(
            state,
            notify,
            Notification {
                title,
                body: format!("{} started a call. Join if you can.", me.username),
                tag: format!("group-call-{conversation_id}"),
                url: format!("/?c={conversation_id}"),
                ..Default::default()
            },
        );
    }
    Ok(())
}

/// Removes participants matching `gone` and tells the groups affected.
async fn remove_where(state: &AppState, gone: impl Fn(i64, &Participant) -> bool) {
    let changed: Vec<(i64, ServerEvent)> = {
        let mut rooms = state.group_calls.rooms.lock().unwrap();
        let mut changed = Vec::new();
        for (&id, room) in rooms.iter_mut() {
            let before = room.participants.len();
            room.participants.retain(|p| !gone(id, p));
            if room.participants.len() != before {
                let event = if room.participants.is_empty() {
                    ended(id)
                } else {
                    room.event(id)
                };
                changed.push((id, event));
            }
        }
        rooms.retain(|_, r| !r.participants.is_empty());
        changed
    };
    for (id, event) in changed {
        announce(state, id, &event).await;
    }
}

pub async fn leave(state: &AppState, me: &User, conversation_id: i64, device: &str) {
    remove_where(state, |id, p| {
        id == conversation_id && p.user_id == me.id && p.device == device
    })
    .await;
}

pub fn signal(
    state: &AppState,
    me: &User,
    conversation_id: i64,
    device: &str,
    to: &str,
    to_device: &str,
    signal: &str,
) -> Result<(), AppError> {
    if signal.len() > MAX_SIGNAL_BYTES {
        return Err(AppError::BadRequest("call setup is too large".into()));
    }
    let target = {
        let rooms = state.group_calls.rooms.lock().unwrap();
        let room = rooms
            .get(&conversation_id)
            .ok_or_else(|| AppError::NotFound("this call has ended".into()))?;
        let mine = room
            .participants
            .iter()
            .any(|p| p.user_id == me.id && p.device == device);
        let target = room
            .participants
            .iter()
            .find(|p| p.username == to && p.device == to_device)
            .map(|p| p.user_id);
        match (mine, target) {
            (true, Some(target)) => target,
            // Someone just left; nothing to do.
            _ => return Ok(()),
        }
    };
    state.hub.send(
        target,
        &ServerEvent::GroupCallSignal {
            conversation_id,
            from: me.username.clone(),
            from_device: device.to_owned(),
            to_device: to_device.to_owned(),
            signal: signal.to_owned(),
        },
    );
    Ok(())
}

/// Calls going on in the user's groups, for a device that just connected.
pub async fn current_for(state: &AppState, user_id: i64) -> Vec<ServerEvent> {
    let rooms: Vec<(i64, Room)> = state
        .group_calls
        .rooms
        .lock()
        .unwrap()
        .iter()
        .map(|(&id, r)| (id, r.clone()))
        .collect();
    let mut events = Vec::new();
    for (id, room) in rooms {
        if let Ok(Some(_)) = state.db.membership(id, user_id).await {
            events.push(room.event(id));
        }
    }
    events
}

/// When a connection drops, whoever joined over it leaves the call unless it
/// comes back (and joins again) within a few seconds.
pub fn connection_closed(state: &AppState, user_id: i64, conn_id: u64) {
    let state = state.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(RECONNECT_SECS)).await;
        remove_where(&state, |_, p| p.user_id == user_id && p.conn_id == conn_id).await;
    });
}

#[cfg(test)]
mod tests {
    use super::valid_device;

    #[test]
    fn device_ids_are_checked() {
        assert!(valid_device("3f2a9c1e-77aa-4b0e"));
        assert!(!valid_device("short"));
        assert!(!valid_device("has spaces in it!"));
    }
}
