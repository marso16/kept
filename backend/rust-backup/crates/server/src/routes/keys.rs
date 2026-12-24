use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use proto::{ConversationKeys, NewConversationKey, PublicKey};

use crate::AppState;
use crate::auth::AuthUser;
use crate::error::AppError;

/// Members of a chat and their public keys, for locking a new chat key.
pub async fn members(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<Vec<PublicKey>>, AppError> {
    Ok(Json(crate::e2e::member_keys(&state, &auth.user, id).await?))
}

pub async fn get(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<ConversationKeys>, AppError> {
    Ok(Json(
        crate::e2e::conversation_keys(&state, &auth.user, id).await?,
    ))
}

/// 409 when someone else made one first or the members changed: fetch and retry.
pub async fn add(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<NewConversationKey>,
) -> Result<StatusCode, AppError> {
    crate::e2e::add_conversation_key(&state, &auth.user, id, &req).await?;
    Ok(StatusCode::NO_CONTENT)
}
