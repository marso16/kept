use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use proto::{InviteLink, InvitePreview, NewInvite, RequestResult};

use crate::AppState;
use crate::auth::AuthUser;
use crate::contacts;
use crate::error::AppError;

/// Who an invite link belongs to, shown before accepting it.
pub async fn preview(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(code): Path<String>,
) -> Result<Json<InvitePreview>, AppError> {
    let owner = contacts::invite_owner(&state, &auth.user, &code).await?;
    Ok(Json(InvitePreview {
        username: owner.username,
    }))
}

pub async fn accept(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(code): Path<String>,
) -> Result<Json<RequestResult>, AppError> {
    Ok(Json(
        contacts::accept_invite(&state, &auth.user, &code).await?,
    ))
}

/// Your extra invite links that still work.
pub async fn list_mine(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<Vec<InviteLink>>, AppError> {
    Ok(Json(state.db.active_invites(auth.user.id).await?))
}

pub async fn create(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<NewInvite>,
) -> Result<Json<InviteLink>, AppError> {
    Ok(Json(
        contacts::create_invite(&state, &auth.user, &body).await?,
    ))
}

pub async fn revoke(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(code): Path<String>,
) -> Result<StatusCode, AppError> {
    contacts::revoke_invite(&state, &auth.user, &code).await?;
    Ok(StatusCode::NO_CONTENT)
}
