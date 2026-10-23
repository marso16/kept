use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use proto::{AuthResponse, Credentials};

use crate::AppState;
use crate::auth::{
    AuthUser, LOGIN_FAILURES, LOGIN_WINDOW, check_new_password, hash_password, hash_token,
    login_key, new_discriminator, new_invite_code, new_token, verify_password,
};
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
    check_new_password(&c.password)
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
        .create_user(
            &creds.username,
            &hash,
            new_discriminator(),
            &new_invite_code(),
        )
        .await?
        .ok_or_else(|| AppError::Conflict("username is taken".into()))?;
    tracing::info!(username = %user.username, "registered");
    Ok((StatusCode::CREATED, issue_session(&state, user).await?))
}

pub async fn login(
    State(state): State<AppState>,
    Json(creds): Json<Credentials>,
) -> Result<Json<AuthResponse>, AppError> {
    let key = login_key(&creds.username);
    if state.limiter.is_limited(&key, LOGIN_FAILURES, LOGIN_WINDOW) {
        return Err(AppError::TooManyRequests);
    }
    let found = state.db.user_with_password_hash(&creds.username).await?;
    let valid = match found {
        Some((user, hash)) => {
            let password = creds.password;
            let ok = tokio::task::spawn_blocking(move || verify_password(&password, &hash)).await?;
            ok.then_some(user)
        }
        None => None,
    };
    let Some(user) = valid else {
        state.limiter.record(&key);
        return Err(AppError::Unauthorized);
    };
    if state.db.is_suspended(user.id).await? {
        return Err(AppError::Forbidden("this account is suspended".into()));
    }
    issue_session(&state, user).await
}

pub async fn logout(State(state): State<AppState>, auth: AuthUser) -> Result<StatusCode, AppError> {
    state.db.delete_session(&auth.token_hash).await?;
    Ok(StatusCode::NO_CONTENT)
}
