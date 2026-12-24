use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use proto::{AppPushDevice, PushInfo, PushSubscription, RemoveAppPush, RemovePush};

use crate::AppState;
use crate::auth::AuthUser;
use crate::error::AppError;
use crate::push::allowed_endpoint;

pub async fn info(State(state): State<AppState>, _auth: AuthUser) -> Json<PushInfo> {
    Json(PushInfo {
        public_key: state.push.as_ref().map(|p| p.public_key().to_owned()),
        app: state.fcm.is_some(),
    })
}

fn looks_like_key(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_=".contains(&b))
}

pub async fn subscribe(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(sub): Json<PushSubscription>,
) -> Result<StatusCode, AppError> {
    if state.push.is_none() {
        return Err(AppError::Unavailable(
            "notifications are not set up on this server".into(),
        ));
    }
    if !allowed_endpoint(&sub.endpoint) {
        return Err(AppError::BadRequest(
            "this browser's push service is not supported".into(),
        ));
    }
    if !looks_like_key(&sub.keys.p256dh, 200) || !looks_like_key(&sub.keys.auth, 100) {
        return Err(AppError::BadRequest("invalid push keys".into()));
    }
    state
        .db
        .save_push(
            auth.user.id,
            &auth.token_hash,
            &sub.endpoint,
            &sub.keys.p256dh,
            &sub.keys.auth,
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn unsubscribe(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<RemovePush>,
) -> Result<StatusCode, AppError> {
    state.db.delete_push(auth.user.id, &req.endpoint).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Reverses base64url (padding optional); None if it is not base64url.
fn from_b64url(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let (mut acc, mut bits) = (0u32, 0);
    for c in s.trim_end_matches('=').bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

pub async fn subscribe_app(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(device): Json<AppPushDevice>,
) -> Result<StatusCode, AppError> {
    if state.fcm.is_none() {
        return Err(AppError::Unavailable(
            "app notifications are not set up on this server".into(),
        ));
    }
    // Firebase tokens are long strings of letters, digits and a few marks.
    let token_ok = (20..=4096).contains(&device.token.len())
        && device
            .token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_:".contains(&b));
    let key = from_b64url(&device.key).filter(|k| k.len() == 32);
    let (true, Some(key)) = (token_ok, key) else {
        return Err(AppError::BadRequest("invalid app device".into()));
    };
    state
        .db
        .save_app_device(auth.user.id, &auth.token_hash, &device.token, &key)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn unsubscribe_app(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<RemoveAppPush>,
) -> Result<StatusCode, AppError> {
    state.db.delete_app_device(auth.user.id, &req.token).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::from_b64url;
    use crate::push::b64url;

    #[test]
    fn device_keys_round_trip() {
        let key: Vec<u8> = (0..32).collect();
        assert_eq!(from_b64url(&b64url(&key)).unwrap(), key);
        assert_eq!(from_b64url("Zm9v=").unwrap(), b"foo");
        assert!(from_b64url("not base64!").is_none());
    }
}
