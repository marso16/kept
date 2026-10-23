use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use proto::{AuthResponse, Credentials};

use crate::AppState;
use crate::auth::{AuthUser, hash_password, hash_token, new_token, verify_password};
use crate::db::User;
use crate::error::AppError;

fn validate_credentials(c: &Credentials) -> Result<(), AppError> {
    let name_ok = (3..=32).contains(&c.username.len())
        && c.username
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_');
    if !name_ok {
        return Err(AppError::BadRequest(
            "username must be 3-32 characters of letters, digits or _".into(),
        ));
    }
    if c.password.chars().count() < 8 {
        return Err(AppError::BadRequest(
            "password must be at least 8 characters".into(),
        ));
    }
    Ok(())
}

async fn issue_session(state: &AppState, user: User) -> Result<Json<AuthResponse>, AppError> {
    let token = new_token();
    state
        .db
        .create_session(user.id, &hash_token(&token))
        .await?;
    Ok(Json(AuthResponse {
        token,
        username: user.username,
    }))
}

pub async fn register(
    State(state): State<AppState>,
    Json(creds): Json<Credentials>,
) -> Result<(StatusCode, Json<AuthResponse>), AppError> {
    validate_credentials(&creds)?;
    let password = creds.password;
    let hash = tokio::task::spawn_blocking(move || hash_password(&password)).await??;
    let user = state
        .db
        .create_user(&creds.username, &hash)
        .await?
        .ok_or_else(|| AppError::Conflict("username is taken".into()))?;
    tracing::info!(username = %user.username, "registered");
    Ok((StatusCode::CREATED, issue_session(&state, user).await?))
}

pub async fn login(
    State(state): State<AppState>,
    Json(creds): Json<Credentials>,
) -> Result<Json<AuthResponse>, AppError> {
    let Some((user, hash)) = state.db.user_with_password_hash(&creds.username).await? else {
        return Err(AppError::Unauthorized);
    };
    let password = creds.password;
    let valid = tokio::task::spawn_blocking(move || verify_password(&password, &hash)).await?;
    if !valid {
        return Err(AppError::Unauthorized);
    }
    issue_session(&state, user).await
}

pub async fn logout(State(state): State<AppState>, auth: AuthUser) -> Result<StatusCode, AppError> {
    state.db.delete_session(&auth.token_hash).await?;
    Ok(StatusCode::NO_CONTENT)
}
