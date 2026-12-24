//! One-to-one voice calls. The audio goes directly between the two browsers
//! (WebRTC); the server only passes the setup messages along, knows who is in
//! a call (for "busy" and the ring timeout), and hands out the STUN/TURN
//! servers browsers use to find a route to each other.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use hmac::{Hmac, Mac};
use proto::{CallEndReason, ConversationKind, IceServer, ServerEvent};
use sha1::Sha1;

use crate::AppState;
use crate::chat::can_write;
use crate::conversations::membership;
use crate::db::{User, now_millis};
use crate::error::AppError;
use crate::push::{self, Notification};

/// How long a call rings before it counts as missed.
const RING_SECS: u64 = 45;
/// A dropped connection gets this long to come back before its call ends.
const RECONNECT_SECS: u64 = 15;
const CALLS_PER_HOUR: usize = 30;
const MAX_SDP_BYTES: usize = 32 * 1024;
const MAX_CANDIDATE_BYTES: usize = 4 * 1024;
/// TURN credentials are valid this long.
const TURN_TTL_SECS: i64 = 12 * 3600;

/// STUN and TURN servers, from `STUN_URLS`, `TURN_URLS` and `TURN_SECRET`.
#[derive(Debug, Clone, Default)]
pub struct IceConfig {
    stun: Vec<String>,
    turn: Vec<String>,
    /// coturn's `static-auth-secret`, for short-lived credentials.
    turn_secret: Option<String>,
}

fn url_list(name: &str, default: &str) -> Vec<String> {
    std::env::var(name)
        .unwrap_or_else(|_| default.to_owned())
        .split(',')
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .map(str::to_owned)
        .collect()
}

impl IceConfig {
    /// Without settings, Google's public STUN server helps browsers find their
    /// public address. Set `STUN_URLS=` (empty) to use none, or point it and
    /// `TURN_URLS` at your own coturn.
    pub fn from_env() -> Self {
        Self {
            stun: url_list("STUN_URLS", "stun:stun.l.google.com:19302"),
            turn: url_list("TURN_URLS", ""),
            turn_secret: std::env::var("TURN_SECRET").ok().filter(|s| !s.is_empty()),
        }
    }

    pub fn has_turn(&self) -> bool {
        !self.turn.is_empty() && self.turn_secret.is_some()
    }

    /// The servers for one user. TURN gets coturn's "REST API" credentials:
    /// the username carries an expiry, the password is an HMAC of it.
    pub fn servers_for(&self, user: &User) -> Vec<IceServer> {
        let mut servers = Vec::new();
        if !self.stun.is_empty() {
            servers.push(IceServer {
                urls: self.stun.clone(),
                username: None,
                credential: None,
            });
        }
        if let (false, Some(secret)) = (self.turn.is_empty(), &self.turn_secret) {
            let username = format!("{}:{}", now_millis() / 1000 + TURN_TTL_SECS, user.id);
            let mut mac = Hmac::<Sha1>::new_from_slice(secret.as_bytes()).expect("any key size");
            mac.update(username.as_bytes());
            servers.push(IceServer {
                urls: self.turn.clone(),
                username: Some(username),
                credential: Some(base64(&mac.finalize().into_bytes())),
            });
        }
        servers
    }
}

/// Standard base64 with padding, as coturn expects.
fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().fold(0u32, |n, &b| (n << 8) | u32::from(b)) << (8 * (3 - chunk.len()));
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ALPHABET[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

#[derive(Debug, Clone)]
struct Call {
    conversation_id: i64,
    caller: i64,
    caller_name: String,
    callee: i64,
    offer: String,
    video: bool,
    answered: bool,
    /// The caller was told it rings (once, from the first device that does).
    ringing: bool,
    /// Lets the callee's phone decline from its ringing screen without
    /// signing in (it travels only inside the encrypted call notification).
    decline_secret: String,
}

impl Call {
    fn other(&self, user_id: i64) -> Option<i64> {
        if user_id == self.caller {
            Some(self.callee)
        } else if user_id == self.callee {
            Some(self.caller)
        } else {
            None
        }
    }

    /// "voice call" or "video call", for notifications.
    fn kind(&self) -> &'static str {
        if self.video {
            "video call"
        } else {
            "voice call"
        }
    }

    fn incoming(&self, call_id: &str) -> ServerEvent {
        ServerEvent::CallIncoming {
            call_id: call_id.to_owned(),
            conversation_id: self.conversation_id,
            from: self.caller_name.clone(),
            sdp: self.offer.clone(),
            video: self.video,
        }
    }
}

#[derive(Default)]
pub struct Calls {
    active: Mutex<HashMap<String, Call>>,
}

impl Calls {
    /// In a one-to-one call (ringing included).
    pub fn busy(&self, user_id: i64) -> bool {
        self.active
            .lock()
            .unwrap()
            .values()
            .any(|c| c.other(user_id).is_some())
    }

    fn get(&self, call_id: &str) -> Option<Call> {
        self.active.lock().unwrap().get(call_id).cloned()
    }

    fn take(&self, call_id: &str) -> Option<Call> {
        self.active.lock().unwrap().remove(call_id)
    }

    fn involving(&self, user_id: i64) -> Vec<(String, Call)> {
        self.active
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, c)| c.other(user_id).is_some())
            .map(|(id, c)| (id.clone(), c.clone()))
            .collect()
    }
}

fn valid_call_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn not_found() -> AppError {
    AppError::NotFound("this call has ended".into())
}

fn ended(state: &AppState, call_id: &str, users: &[i64], reason: CallEndReason) {
    let event = ServerEvent::CallEnded {
        call_id: call_id.to_owned(),
        reason,
    };
    for &user in users {
        state.hub.send(user, &event);
    }
    // A phone ringing for this call stops (browsers never see this one).
    let stop = serde_json::json!({ "kind": "call_end", "call_id": call_id });
    push::notify_app(state, users.to_vec(), stop.to_string().into_bytes());
}

fn random_secret() -> String {
    use rand_core::{OsRng, RngCore};
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The callee's device is ringing: tell the caller, once.
fn mark_ringing(
    state: &AppState,
    call_id: &str,
    callee: Option<i64>,
    secret: Option<&str>,
) -> Result<(), AppError> {
    let caller = {
        let mut active = state.calls.active.lock().unwrap();
        let call = active.get_mut(call_id).ok_or_else(not_found)?;
        let allowed = match (callee, secret) {
            (Some(id), _) => call.callee == id,
            (None, Some(secret)) => same(&call.decline_secret, secret),
            _ => false,
        };
        if !allowed {
            return Err(not_found());
        }
        if call.ringing || call.answered {
            return Ok(());
        }
        call.ringing = true;
        call.caller
    };
    state.hub.send(
        caller,
        &ServerEvent::CallRinging {
            call_id: call_id.to_owned(),
        },
    );
    Ok(())
}

/// From the callee's open app.
pub fn ringing(state: &AppState, me: &User, call_id: &str) -> Result<(), AppError> {
    mark_ringing(state, call_id, Some(me.id), None)
}

/// From the phone's ringing screen, with the secret from its call notification.
pub fn ringing_with_secret(state: &AppState, call_id: &str, secret: &str) -> Result<(), AppError> {
    mark_ringing(state, call_id, None, Some(secret))
}

/// Compares secrets in constant time.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}

/// Declines a ringing call from the phone's ringing screen. The secret came
/// in that phone's encrypted call notification, so no session is needed.
pub fn decline_with_secret(state: &AppState, call_id: &str, secret: &str) -> Result<(), AppError> {
    let call = state.calls.get(call_id).ok_or_else(not_found)?;
    if !same(&call.decline_secret, secret) || call.answered {
        return Err(not_found());
    }
    if let Some(call) = state.calls.take(call_id) {
        ended(
            state,
            call_id,
            &[call.caller, call.callee],
            CallEndReason::Declined,
        );
    }
    Ok(())
}

pub async fn start(
    state: &AppState,
    me: &User,
    call_id: &str,
    conversation_id: i64,
    sdp: &str,
    video: bool,
) -> Result<(), AppError> {
    if !valid_call_id(call_id) {
        return Err(AppError::BadRequest("invalid call id".into()));
    }
    if sdp.len() > MAX_SDP_BYTES {
        return Err(AppError::BadRequest("call setup is too large".into()));
    }
    if !state.limiter.hit(
        &format!("call:{}", me.id),
        CALLS_PER_HOUR,
        Duration::from_secs(3600),
    ) {
        return Err(AppError::TooManyRequests);
    }
    if membership(state, me, conversation_id).await?.kind != ConversationKind::Direct {
        return Err(AppError::BadRequest(
            "calls work in direct chats only".into(),
        ));
    }
    // Same rule as messages: only between contacts.
    let members = can_write(state, me, conversation_id).await?;
    let callee = members
        .into_iter()
        .find(|&id| id != me.id)
        .ok_or_else(|| AppError::BadRequest("nobody to call".into()))?;

    if state.group_calls.involves(me.id) {
        return Err(AppError::Conflict("you are already in a call".into()));
    }
    if state.group_calls.involves(callee) {
        ended(state, call_id, &[me.id], CallEndReason::Busy);
        return Ok(());
    }
    {
        let mut active = state.calls.active.lock().unwrap();
        if active.contains_key(call_id) {
            return Err(AppError::Conflict("that call id is taken".into()));
        }
        if active.values().any(|c| c.other(me.id).is_some()) {
            return Err(AppError::Conflict("you are already in a call".into()));
        }
        if active.values().any(|c| c.other(callee).is_some()) {
            drop(active);
            ended(state, call_id, &[me.id], CallEndReason::Busy);
            return Ok(());
        }
        active.insert(
            call_id.to_owned(),
            Call {
                conversation_id,
                caller: me.id,
                caller_name: me.username.clone(),
                callee,
                offer: sdp.to_owned(),
                video,
                answered: false,
                ringing: false,
                decline_secret: random_secret(),
            },
        );
    }

    // "Ringing" comes later, when the callee's device says it rings.
    if let Some(call) = state.calls.get(call_id) {
        state.hub.send(callee, &call.incoming(call_id));
    }
    // Calls follow Calm mode like messages: quiet means no ringing push.
    let ring = crate::calm::filter_push(
        state,
        &[callee],
        me.id,
        conversation_id,
        crate::calm::Ping::Call,
    )
    .await;
    let browsers = Notification {
        title: me.username.clone(),
        body: if video {
            "Incoming video call"
        } else {
            "Incoming voice call"
        }
        .into(),
        tag: format!("call-{call_id}"),
        url: format!("/?c={conversation_id}"),
        ..Default::default()
    };
    push::notify_web(
        state,
        ring.clone(),
        serde_json::to_vec(&browsers).expect("notification serializes"),
    );
    // The app rings full screen, with Accept and Decline.
    if let Some(call) = state.calls.get(call_id) {
        let ringing = serde_json::json!({
            "kind": "call",
            "call_id": call_id,
            "from": me.username,
            "video": video,
            "conversation_id": conversation_id,
            "url": format!("/?c={conversation_id}"),
            "secret": call.decline_secret,
        });
        push::notify_app(state, ring, ringing.to_string().into_bytes());
    }

    let state = state.clone();
    let call_id = call_id.to_owned();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(RING_SECS)).await;
        let missed = {
            let mut active = state.calls.active.lock().unwrap();
            match active.get(&call_id) {
                Some(c) if !c.answered => active.remove(&call_id),
                _ => None,
            }
        };
        if let Some(call) = missed {
            ended(
                &state,
                &call_id,
                &[call.caller, call.callee],
                CallEndReason::Missed,
            );
            push::notify(
                &state,
                vec![call.callee],
                Notification {
                    title: call.caller_name.clone(),
                    body: format!("Missed {}", call.kind()),
                    tag: format!("call-{call_id}"),
                    url: format!("/?c={}", call.conversation_id),
                    ..Default::default()
                },
            );
        }
    });
    Ok(())
}

pub fn answer(state: &AppState, me: &User, call_id: &str, sdp: &str) -> Result<(), AppError> {
    if sdp.len() > MAX_SDP_BYTES {
        return Err(AppError::BadRequest("call setup is too large".into()));
    }
    let caller = {
        let mut active = state.calls.active.lock().unwrap();
        let call = active.get_mut(call_id).ok_or_else(not_found)?;
        if call.callee != me.id || call.answered {
            return Err(not_found());
        }
        call.answered = true;
        call.caller
    };
    state.hub.send(
        caller,
        &ServerEvent::CallAccepted {
            call_id: call_id.to_owned(),
            sdp: sdp.to_owned(),
        },
    );
    // My other devices stop ringing (the one that answered ignores this).
    ended(state, call_id, &[me.id], CallEndReason::AnsweredElsewhere);
    Ok(())
}

pub fn ice(state: &AppState, me: &User, call_id: &str, candidate: &str) -> Result<(), AppError> {
    if candidate.len() > MAX_CANDIDATE_BYTES {
        return Err(AppError::BadRequest("call setup is too large".into()));
    }
    let call = state.calls.get(call_id).ok_or_else(not_found)?;
    let other = call.other(me.id).ok_or_else(not_found)?;
    state.hub.send(
        other,
        &ServerEvent::CallIce {
            call_id: call_id.to_owned(),
            candidate: candidate.to_owned(),
        },
    );
    Ok(())
}

/// Hang up, cancel before they answer, or decline a ringing call.
pub fn end(state: &AppState, me: &User, call_id: &str) {
    let Some(call) = state.calls.get(call_id) else {
        return;
    };
    if call.other(me.id).is_none() {
        return;
    }
    let Some(call) = state.calls.take(call_id) else {
        return;
    };
    let reason = if !call.answered && me.id == call.callee {
        CallEndReason::Declined
    } else {
        CallEndReason::HungUp
    };
    ended(state, call_id, &[call.caller, call.callee], reason);
}

/// A device that connects while a call is ringing for it should ring too.
pub fn ringing_for(state: &AppState, user_id: i64) -> Vec<ServerEvent> {
    state
        .calls
        .involving(user_id)
        .into_iter()
        .filter(|(_, c)| c.callee == user_id && !c.answered)
        .map(|(id, c)| c.incoming(&id))
        .collect()
}

/// When someone's last connection drops, give it a moment to come back, then
/// end their calls. A call still ringing for someone offline is left to its
/// timeout, since they may open the app from the notification.
pub fn went_offline(state: &AppState, user_id: i64) {
    let state = state.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(RECONNECT_SECS)).await;
        if state.hub.is_online(user_id) {
            return;
        }
        for (call_id, call) in state.calls.involving(user_id) {
            if call.callee == user_id && !call.answered {
                continue;
            }
            if state.calls.take(&call_id).is_some() {
                ended(
                    &state,
                    &call_id,
                    &[call.caller, call.callee],
                    CallEndReason::ConnectionLost,
                );
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_known_values() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(&[0xfb, 0xff]), "+/8=");
    }

    #[test]
    fn call_ids_are_checked() {
        assert!(valid_call_id("3f2a9c1e-77aa-4b0e-9d1c-0a1b2c3d4e5f"));
        assert!(!valid_call_id("short"));
        assert!(!valid_call_id("has spaces in it"));
    }
}
