use axum::Json;
use axum::extract::State;

use crate::AppState;
use crate::auth::AuthUser;
use crate::error::AppError;

pub async fn list(
    State(state): State<AppState>,
    _auth: AuthUser,
) -> Result<Json<Vec<String>>, AppError> {
    Ok(Json(state.db.list_usernames().await?))
}
