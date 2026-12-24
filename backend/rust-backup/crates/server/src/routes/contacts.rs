use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use proto::{Boundaries, ContactList, ContactRequestBody, RequestResult};

use crate::AppState;
use crate::auth::AuthUser;
use crate::contacts;
use crate::error::AppError;

pub async fn list(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ContactList>, AppError> {
    let hub = &state.hub;
    let list = state
        .db
        .contact_list(auth.user.id, |id| hub.is_online(id))
        .await?;
    Ok(Json(list))
}

pub async fn request(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<ContactRequestBody>,
) -> Result<Json<RequestResult>, AppError> {
    Ok(Json(
        contacts::request_by_handle(&state, &auth.user, &body.handle, body.note.as_deref()).await?,
    ))
}

pub async fn accept(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(username): Path<String>,
) -> Result<StatusCode, AppError> {
    contacts::accept(&state, &auth.user, &username).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn decline(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(username): Path<String>,
) -> Result<StatusCode, AppError> {
    contacts::decline(&state, &auth.user, &username).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn remove(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(username): Path<String>,
) -> Result<StatusCode, AppError> {
    contacts::remove(&state, &auth.user, &username).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn block(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(username): Path<String>,
) -> Result<StatusCode, AppError> {
    contacts::block(&state, &auth.user, &username).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn unblock(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(username): Path<String>,
) -> Result<StatusCode, AppError> {
    contacts::unblock(&state, &auth.user, &username).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn boundaries(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(username): Path<String>,
    Json(body): Json<Boundaries>,
) -> Result<StatusCode, AppError> {
    contacts::set_boundaries(&state, &auth.user, &username, body).await?;
    Ok(StatusCode::NO_CONTENT)
}
