use axum::Json;
use axum::extract::{Path, State};
use proto::{InvitePreview, RequestResult};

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
