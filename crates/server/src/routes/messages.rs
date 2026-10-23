use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use proto::{Conversation, Message, SendRequest};
use serde::Deserialize;

use crate::AppState;
use crate::auth::AuthUser;
use crate::chat::deliver;
use crate::error::AppError;

pub async fn conversations(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<Vec<Conversation>>, AppError> {
    Ok(Json(state.db.conversations(&auth.user).await?))
}

#[derive(Deserialize)]
pub struct HistoryParams {
    before: Option<i64>,
    limit: Option<u32>,
}

pub async fn history(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(peer): Path<String>,
    Query(params): Query<HistoryParams>,
) -> Result<Json<Vec<Message>>, AppError> {
    let peer = state
        .db
        .user_by_name(&peer)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("no such user: {peer}")))?;
    let limit = params.limit.unwrap_or(50).clamp(1, 200);
    let messages = state
        .db
        .history(auth.user.id, peer.id, params.before, limit)
        .await?;
    Ok(Json(messages))
}

pub async fn send(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(peer): Path<String>,
    Json(req): Json<SendRequest>,
) -> Result<(StatusCode, Json<Message>), AppError> {
    let message = deliver(&state, &auth.user, &peer, &req.body).await?;
    Ok((StatusCode::CREATED, Json(message)))
}
