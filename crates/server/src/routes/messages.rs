use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use proto::{
    AddMember, Conversation, CreateGroup, EditRequest, Message, OpenDirect, ReactRequest,
    ReadRequest, RenameGroup, SendRequest, SetFade,
};
use serde::Deserialize;

use crate::AppState;
use crate::auth::AuthUser;
use crate::error::AppError;
use crate::{chat, conversations, fade};

pub async fn list(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<Vec<Conversation>>, AppError> {
    Ok(Json(state.db.conversations(&auth.user, None).await?))
}

pub async fn get(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<Conversation>, AppError> {
    Ok(Json(conversations::summary(&state, &auth.user, id).await?))
}

pub async fn open_direct(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<OpenDirect>,
) -> Result<Json<Conversation>, AppError> {
    Ok(Json(
        conversations::open_direct(&state, &auth.user, &req.username).await?,
    ))
}

pub async fn create_group(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<CreateGroup>,
) -> Result<(StatusCode, Json<Conversation>), AppError> {
    let group = conversations::create_group(&state, &auth.user, &req.title, &req.members).await?;
    Ok((StatusCode::CREATED, Json(group)))
}

pub async fn rename(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<RenameGroup>,
) -> Result<Json<Conversation>, AppError> {
    Ok(Json(
        conversations::rename(&state, &auth.user, id, &req.title).await?,
    ))
}

pub async fn add_member(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<AddMember>,
) -> Result<Json<Conversation>, AppError> {
    Ok(Json(
        conversations::add_member(&state, &auth.user, id, &req.username).await?,
    ))
}

pub async fn remove_member(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((id, username)): Path<(i64, String)>,
) -> Result<StatusCode, AppError> {
    conversations::remove_member(&state, &auth.user, id, &username).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct HistoryParams {
    before: Option<i64>,
    limit: Option<u32>,
}

pub async fn history(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Query(params): Query<HistoryParams>,
) -> Result<Json<Vec<Message>>, AppError> {
    conversations::membership(&state, &auth.user, id).await?;
    let limit = params.limit.unwrap_or(50).clamp(1, 200);
    Ok(Json(state.db.history(id, params.before, limit).await?))
}

pub async fn send(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<SendRequest>,
) -> Result<(StatusCode, Json<Message>), AppError> {
    let message = chat::deliver(
        &state,
        &auth.user,
        id,
        &req.body,
        req.reply_to,
        &req.attachments,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(message)))
}

pub async fn read(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<ReadRequest>,
) -> Result<StatusCode, AppError> {
    chat::mark_read(&state, &auth.user, id, req.up_to).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn edit(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<EditRequest>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(chat::edit(&state, &auth.user, id, &req.body).await?))
}

pub async fn delete(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(chat::delete(&state, &auth.user, id).await?))
}

pub async fn react(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<ReactRequest>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(
        chat::react(&state, &auth.user, id, Some(&req.emoji)).await?,
    ))
}

pub async fn unreact(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(chat::react(&state, &auth.user, id, None).await?))
}

pub async fn set_fade(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<SetFade>,
) -> Result<Json<Conversation>, AppError> {
    Ok(Json(
        fade::set_fade(&state, &auth.user, id, req.seconds).await?,
    ))
}

/// The chat's Kept shelf.
pub async fn kept(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<Vec<Message>>, AppError> {
    Ok(Json(fade::shelf(&state, &auth.user, id).await?))
}

pub async fn keep(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(fade::keep(&state, &auth.user, id, true).await?))
}

pub async fn unkeep(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(fade::keep(&state, &auth.user, id, false).await?))
}
