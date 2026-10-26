use axum::Json;
use axum::extract::{Path, State};
use axum::http::header::USER_AGENT;
use axum::http::{HeaderMap, StatusCode};
use proto::{
    AuthResponse, Credentials, KeySetup, MyKey, NewRecoveryCodes, Prelogin, Recover, RecoverKey,
    RecoverKeyRequest, RecoveryCodes, RecoveryStatus,
};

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

/// The device's name for the Devices list, from its User-Agent.
pub(super) fn device_label(headers: &HeaderMap) -> String {
    let ua = headers
        .get(USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    crate::devices::label(ua)
}

/// A new session for `user`, with what the device needs to open its keys:
/// the private key locked with the password, or `needs_keys` for an account
/// from before encryption.
pub(super) async fn issue_session(
    state: &AppState,
    user: User,
    label: &str,
    recovery_codes: Vec<String>,
) -> Result<Json<AuthResponse>, AppError> {
    let token = new_token();
    state
        .db
        .create_session(user.id, &hash_token(&token), label)
        .await?;
    let (kdf, salt, _, key_box) = state.db.account_keys(user.id).await?;
    Ok(Json(AuthResponse {
        token,
        username: user.username,
        recovery_codes,
        needs_keys: kdf == "legacy" || key_box.is_none(),
        key_box,
        salt,
    }))
}

pub async fn register(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(creds): Json<Credentials>,
) -> Result<(StatusCode, Json<AuthResponse>), AppError> {
    validate_credentials(&creds)?;
    let Some(keys) = creds.keys else {
        return Err(AppError::BadRequest(
            "Kept now encrypts every message end to end. Update Kept (or reload the page) to make an account.".into(),
        ));
    };
    crate::e2e::check_keys(&keys)?;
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
    state
        .db
        .set_account_keys(
            user.id,
            &hash,
            &keys.salt,
            &keys.public_key,
            &keys.key_box,
            &crate::e2e::recovery_rows(&keys),
        )
        .await?;
    tracing::info!(username = %user.username, "registered");
    // The device made the recovery codes and shows them itself.
    Ok((
        StatusCode::CREATED,
        issue_session(&state, user, &device_label(&headers), Vec::new()).await?,
    ))
}

pub async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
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
    issue_session(&state, user, &device_label(&headers), Vec::new()).await
}

/// Forgot the password: a recovery code sets a new one and signs this device in.
pub async fn recover(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<Recover>,
) -> Result<Json<AuthResponse>, AppError> {
    let new_box = req
        .salt
        .as_deref()
        .zip(req.key_box.as_deref())
        .map(|(salt, key_box)| crate::recovery::NewBox { salt, key_box });
    let user =
        crate::recovery::recover(&state, &req.username, &req.code, &req.new_password, new_box)
            .await?;
    issue_session(&state, user, &device_label(&headers), Vec::new()).await
}

/// Recovering an account with keys, step one: the private key locked with the code.
pub async fn recover_key(
    State(state): State<AppState>,
    Json(req): Json<RecoverKeyRequest>,
) -> Result<Json<RecoverKey>, AppError> {
    Ok(Json(
        crate::recovery::locked_key(&state, &req.username, &req.code).await?,
    ))
}

/// Before signing in: how the device turns the password into keys.
pub async fn prelogin(
    State(state): State<AppState>,
    Path(username): Path<String>,
) -> Result<Json<Prelogin>, AppError> {
    Ok(Json(crate::e2e::prelogin(&state, &username).await?))
}

/// My locked private key, for a device with a session but not the key.
pub async fn my_key(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<MyKey>, AppError> {
    Ok(Json(crate::e2e::my_key(&state, &auth.user).await?))
}

/// An account from before encryption gets its keys.
pub async fn setup_keys(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<KeySetup>,
) -> Result<StatusCode, AppError> {
    crate::e2e::setup(&state, &auth, &req).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn recovery_status(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<RecoveryStatus>, AppError> {
    Ok(Json(RecoveryStatus {
        left: state.db.recovery_codes_left(auth.user.id).await?,
    }))
}

pub async fn new_recovery_codes(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<NewRecoveryCodes>,
) -> Result<Json<RecoveryCodes>, AppError> {
    Ok(Json(RecoveryCodes {
        codes: crate::recovery::regenerate(&state, &auth, &req.password, &req.codes).await?,
    }))
}

pub async fn logout(State(state): State<AppState>, auth: AuthUser) -> Result<StatusCode, AppError> {
    state.db.delete_session(&auth.token_hash).await?;
    Ok(StatusCode::NO_CONTENT)
}
