use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use proto::{ReportRequest, ReportView, ResolveReport};
use serde::Deserialize;

use crate::AppState;
use crate::auth::AuthUser;
use crate::error::AppError;
use crate::reports;

pub async fn create(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<ReportRequest>,
) -> Result<StatusCode, AppError> {
    reports::create(&state, &auth.user, &req).await?;
    Ok(StatusCode::CREATED)
}

#[derive(Deserialize)]
pub struct ListParams {
    /// open (default), dismissed, actioned or all.
    status: Option<String>,
}

pub async fn list(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(params): Query<ListParams>,
) -> Result<Json<Vec<ReportView>>, AppError> {
    let status = params.status.as_deref().unwrap_or("open");
    Ok(Json(reports::list(&state, &auth.user, Some(status)).await?))
}

pub async fn resolve(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<ResolveReport>,
) -> Result<StatusCode, AppError> {
    reports::resolve(&state, &auth.user, id, req.action).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn unsuspend(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(username): Path<String>,
) -> Result<StatusCode, AppError> {
    reports::unsuspend(&state, &auth.user, &username).await?;
    Ok(StatusCode::NO_CONTENT)
}
