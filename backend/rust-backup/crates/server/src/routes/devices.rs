use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use proto::{Device, LinkApprove, LinkBegin, LinkPoll, LinkRequest, LinkStart};

use super::accounts::{device_label, issue_session};
use crate::AppState;
use crate::auth::AuthUser;
use crate::devices::{self, Poll};
use crate::error::AppError;

pub async fn list(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<Vec<Device>>, AppError> {
    Ok(Json(devices::list(&state, &auth).await?))
}

pub async fn sign_out(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<StatusCode, AppError> {
    devices::sign_out(&state, &auth, &id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// A computer asks for a code to show.
pub async fn start(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<LinkBegin>>,
) -> Result<Json<LinkStart>, AppError> {
    let public_key = body
        .and_then(|Json(b)| b.public_key)
        .filter(|k| !k.is_empty() && k.len() <= 512);
    let (code, secret) = state
        .device_links
        .start(device_label(&headers), public_key)?;
    Ok(Json(LinkStart {
        code,
        secret,
        expires_in: 180,
    }))
}

/// The computer asks whether a phone approved it: 202 while waiting, 410 once
/// the code expired or was declined, the new session when approved.
pub async fn poll(
    State(state): State<AppState>,
    Json(req): Json<LinkPoll>,
) -> Result<Response, AppError> {
    match state.device_links.poll(&req.code, &req.secret) {
        Poll::Waiting => Ok(StatusCode::ACCEPTED.into_response()),
        Poll::Gone => Ok(StatusCode::GONE.into_response()),
        Poll::Approved(user, device, key_box) => {
            if state.db.is_suspended(user.id).await? {
                return Err(AppError::Forbidden("this account is suspended".into()));
            }
            tracing::info!(username = %user.username, "signed in a computer with the phone");
            let Json(mut session) = issue_session(&state, user, &device, Vec::new()).await?;
            // The private key comes locked for this computer, not with the password.
            if key_box.is_some() {
                session.key_box = key_box;
                session.salt = None;
            }
            Ok(Json(session).into_response())
        }
    }
}

/// The phone looks up a code before approving it.
pub async fn peek(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(code): Path<String>,
) -> Result<Json<LinkRequest>, AppError> {
    let (device, public_key) = devices::peek(&state, &auth, &code)?;
    Ok(Json(LinkRequest { device, public_key }))
}

pub async fn approve(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(code): Path<String>,
    body: Option<Json<LinkApprove>>,
) -> Result<StatusCode, AppError> {
    let key_box = body.and_then(|Json(b)| b.key_box);
    devices::approve(&state, &auth, &code, key_box)?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn decline(
    State(state): State<AppState>,
    _auth: AuthUser,
    Path(code): Path<String>,
) -> StatusCode {
    state.device_links.decline(&code);
    StatusCode::NO_CONTENT
}
