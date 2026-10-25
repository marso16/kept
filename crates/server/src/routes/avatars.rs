use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::response::{IntoResponse, Response};
use proto::{Conversation, Profile};

use crate::AppState;
use crate::auth::AuthUser;
use crate::db::AvatarImage;
use crate::error::AppError;
use crate::{avatars, conversations};

/// Links carry the version (`?v=`), so a picture can be cached for good.
fn image(avatar: AvatarImage) -> Response {
    (
        [
            (CONTENT_TYPE, "image/jpeg"),
            (CACHE_CONTROL, "private, max-age=31536000, immutable"),
        ],
        avatar.jpeg,
    )
        .into_response()
}

pub async fn set_mine(
    State(state): State<AppState>,
    auth: AuthUser,
    body: Bytes,
) -> Result<Json<Profile>, AppError> {
    avatars::set_mine(&state, &auth.user, Some(body.to_vec())).await?;
    super::me::profile(&state, auth.user).await
}

pub async fn remove_mine(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<Profile>, AppError> {
    avatars::set_mine(&state, &auth.user, None).await?;
    super::me::profile(&state, auth.user).await
}

pub async fn set_group(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    body: Bytes,
) -> Result<Json<Conversation>, AppError> {
    avatars::set_group(&state, &auth.user, id, Some(body.to_vec())).await?;
    Ok(Json(conversations::summary(&state, &auth.user, id).await?))
}

pub async fn remove_group(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Json<Conversation>, AppError> {
    avatars::set_group(&state, &auth.user, id, None).await?;
    Ok(Json(conversations::summary(&state, &auth.user, id).await?))
}

pub async fn user(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(username): Path<String>,
) -> Result<Response, AppError> {
    Ok(image(avatars::user(&state, &auth.user, &username).await?))
}

pub async fn group(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Response, AppError> {
    Ok(image(avatars::group(&state, &auth.user, id).await?))
}
