use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use proto::{Device, LinkPoll, LinkRequest, LinkStart};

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
) -> Result<Json<LinkStart>, AppError> {
    let (code, secret) = state.device_links.start(device_label(&headers))?;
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
        Poll::Approved(user, device) => {
            if state.db.is_suspended(user.id).await? {
                return Err(AppError::Forbidden("this account is suspended".into()));
            }
            tracing::info!(username = %user.username, "signed in a computer with the phone");
            Ok(issue_session(&state, user, &device, Vec::new())
                .await?
                .into_response())
        }
    }
}

/// The phone looks up a code before approving it.
pub async fn peek(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(code): Path<String>,
) -> Result<Json<LinkRequest>, AppError> {
    Ok(Json(LinkRequest {
        device: devices::peek(&state, &auth, &code)?,
    }))
}

pub async fn approve(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(code): Path<String>,
) -> Result<StatusCode, AppError> {
    devices::approve(&state, &auth, &code)?;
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
