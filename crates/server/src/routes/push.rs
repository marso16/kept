use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use proto::{PushInfo, PushSubscription, RemovePush};

use crate::AppState;
use crate::auth::AuthUser;
use crate::error::AppError;
use crate::push::allowed_endpoint;

pub async fn info(State(state): State<AppState>, _auth: AuthUser) -> Json<PushInfo> {
    Json(PushInfo {
        public_key: state.push.as_ref().map(|p| p.public_key().to_owned()),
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
