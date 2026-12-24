use axum::Json;
use axum::extract::{Query, State};
use proto::Message;
use serde::Deserialize;

use crate::AppState;
use crate::auth::AuthUser;
use crate::error::AppError;

#[derive(Deserialize)]
pub struct SearchParams {
    q: String,
    /// Limit to one conversation.
    conversation: Option<i64>,
    /// Older results: pass the smallest id from the previous page.
    before: Option<i64>,
}

pub async fn search(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(params): Query<SearchParams>,
) -> Result<Json<Vec<Message>>, AppError> {
    Ok(Json(
        crate::search::search(
            &state,
            &auth.user,
            &params.q,
            params.conversation,
            params.before,
        )
        .await?,
    ))
}
