use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use proto::{
    AddMember, Conversation, CreateGroup, EditRequest, Message, NewItem, NewPoll, OpenDirect,
    ReactRequest, ReadRequest, RenameGroup, ScheduleRequest, ScheduledMessage, SendRequest,
    SetChatColor, SetDone, SetFade, Vote,
};
use serde::Deserialize;

use crate::AppState;
use crate::auth::AuthUser;
use crate::db::MediaKind;
use crate::error::AppError;
use crate::{chat, conversations, fade, polls, scheduled};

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
        chat::Outgoing {
            body: &req.body,
            reply_to: req.reply_to,
            attachments: &req.attachments,
            client_key: req.client_key.as_deref(),
            mentions: &req.mentions,
            any_epoch: false,
        },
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
    Ok(Json(
        chat::edit(&state, &auth.user, id, &req.body, &req.mentions).await?,
    ))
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

pub async fn pin(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(chat::pin(&state, &auth.user, id, true).await?))
}

pub async fn unpin(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(chat::pin(&state, &auth.user, id, false).await?))
}

#[derive(Deserialize)]
pub struct MediaParams {
    kind: MediaKind,
    before: Option<i64>,
}

/// Messages with photos, files, voice messages or links, newest first.
pub async fn media(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Query(params): Query<MediaParams>,
) -> Result<Json<Vec<Message>>, AppError> {
    conversations::membership(&state, &auth.user, id).await?;
    Ok(Json(
        state.db.media(id, params.kind, params.before, 60).await?,
    ))
}

pub async fn create_poll(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<NewPoll>,
) -> Result<(StatusCode, Json<Message>), AppError> {
    let message = polls::create(&state, &auth.user, id, &req).await?;
    Ok((StatusCode::CREATED, Json(message)))
}

pub async fn vote(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<Vote>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(polls::vote(&state, &auth.user, id, &req.items).await?))
}

pub async fn close_poll(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(polls::close(&state, &auth.user, id).await?))
}

pub async fn add_item(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<NewItem>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(
        polls::add_item(&state, &auth.user, id, &req.text).await?,
    ))
}

pub async fn set_done(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<SetDone>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(
        polls::set_done(&state, &auth.user, id, req.done).await?,
    ))
}

pub async fn remove_item(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(polls::remove_item(&state, &auth.user, id).await?))
}

/// My messages waiting to be sent in this chat.
pub async fn scheduled(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<Vec<ScheduledMessage>>, AppError> {
    Ok(Json(scheduled::list(&state, &auth.user, id).await?))
}

pub async fn schedule(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<ScheduleRequest>,
) -> Result<(StatusCode, Json<Vec<ScheduledMessage>>), AppError> {
    let list = scheduled::schedule(&state, &auth.user, id, &req).await?;
    Ok((StatusCode::CREATED, Json(list)))
}

#[derive(Deserialize)]
pub struct Reschedule {
    send_at: i64,
}

pub async fn reschedule(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<Reschedule>,
) -> Result<Json<Vec<ScheduledMessage>>, AppError> {
    Ok(Json(
        scheduled::reschedule(&state, &auth.user, id, req.send_at).await?,
    ))
}

pub async fn cancel_scheduled(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<StatusCode, AppError> {
    scheduled::cancel(&state, &auth.user, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn send_scheduled_now(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<StatusCode, AppError> {
    scheduled::send_now(&state, &auth.user, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn set_color(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<SetChatColor>,
) -> Result<Json<Conversation>, AppError> {
    Ok(Json(
        conversations::set_color(&state, &auth.user, id, req.color.as_deref()).await?,
    ))
}

pub async fn share_location(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<proto::ShareLocation>,
) -> Result<(StatusCode, Json<Message>), AppError> {
    let message = crate::locations::share(&state, &auth.user, id, &req).await?;
    Ok((StatusCode::CREATED, Json(message)))
}

pub async fn move_location(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<proto::MoveLocation>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(
        crate::locations::moved(&state, &auth.user, id, &req).await?,
    ))
}

pub async fn stop_location(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<Message>, AppError> {
    Ok(Json(crate::locations::stop(&state, &auth.user, id).await?))
}

/// A map tile, for signed-in people only (so the server is not an open map proxy).
pub async fn tile(
    _auth: AuthUser,
    Path((z, x, y)): Path<(u8, u32, String)>,
) -> Result<axum::response::Response, AppError> {
    use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
    use axum::response::IntoResponse;
    let y: u32 = y
        .trim_end_matches(".png")
        .parse()
        .map_err(|_| AppError::NotFound("no such tile".into()))?;
    let bytes = crate::locations::tile(z, x, y).await?;
    Ok((
        [
            (CONTENT_TYPE, "image/png"),
            (CACHE_CONTROL, "private, max-age=86400"),
        ],
        bytes,
    )
        .into_response())
}
