use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::http::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::response::{IntoResponse, Response};
use proto::{
    CalmSettings, ChangePassword, DeleteAccount, DigestSettings, MentionSetting,
    PauseNotifications, PresenceSetting, Profile, QuietHours, ReceiptSetting, Sessions,
};

use crate::AppState;
use crate::auth::{AuthUser, new_discriminator, new_invite_code};
use crate::contacts::format_handle;
use crate::db::User;
use crate::error::AppError;

pub(crate) async fn profile(state: &AppState, user: User) -> Result<Json<Profile>, AppError> {
    let (discriminator, invite_code, show_presence, show_read_receipts) =
        state.db.profile_fields(user.id).await?;
    let is_admin = crate::reports::is_admin(state, &user);
    let avatar = state.db.avatar_version(user.id).await?;
    let about = state.db.about(user.id).await?;
    Ok(Json(Profile {
        handle: format_handle(&user.username, discriminator),
        username: user.username,
        invite_code,
        show_presence,
        is_admin,
        show_read_receipts,
        avatar,
        about,
    }))
}

pub async fn get(State(state): State<AppState>, auth: AuthUser) -> Result<Json<Profile>, AppError> {
    profile(&state, auth.user).await
}

/// New number for your handle, for when the old one was shared too widely.
pub async fn new_handle(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<Profile>, AppError> {
    state
        .db
        .set_discriminator(auth.user.id, new_discriminator())
        .await?;
    profile(&state, auth.user).await
}

/// New invite link; the old one stops working.
pub async fn new_invite(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<Profile>, AppError> {
    state
        .db
        .set_invite_code(auth.user.id, &new_invite_code())
        .await?;
    profile(&state, auth.user).await
}

/// Show or hide when you are online. Hiding also hides others' status from you.
pub async fn set_presence(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(setting): Json<PresenceSetting>,
) -> Result<StatusCode, AppError> {
    crate::presence::set_visible(&state, &auth.user, setting.show).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn change_password(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<ChangePassword>,
) -> Result<StatusCode, AppError> {
    let new_box = req.salt.as_deref().zip(req.key_box.as_deref());
    crate::account::change_password(
        &state,
        &auth,
        &req.current_password,
        &req.new_password,
        new_box,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn sessions(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<Sessions>, AppError> {
    Ok(Json(Sessions {
        others: crate::account::other_sessions(&state, &auth).await?,
    }))
}

pub async fn sign_out_others(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<Sessions>, AppError> {
    crate::account::sign_out_others(&state, &auth).await?;
    Ok(Json(Sessions { others: 0 }))
}

pub async fn delete_account(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<DeleteAccount>,
) -> Result<StatusCode, AppError> {
    crate::account::delete_account(&state, &auth, &req.password).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Downloads as kept-export-<username>.json.
pub async fn export(State(state): State<AppState>, auth: AuthUser) -> Result<Response, AppError> {
    let body = crate::account::export(&state, &auth.user).await?;
    let disposition = format!(
        "attachment; filename=\"kept-export-{}.json\"",
        auth.user.username
    );
    Ok((
        [
            (CONTENT_TYPE, "application/json".to_owned()),
            (CONTENT_DISPOSITION, disposition),
            (CACHE_CONTROL, "no-store".to_owned()),
        ],
        body,
    )
        .into_response())
}

pub async fn calm(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<CalmSettings>, AppError> {
    Ok(Json(crate::calm::settings(&state, &auth.user).await?))
}

pub async fn quiet_hours(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(hours): Json<QuietHours>,
) -> Result<Json<CalmSettings>, AppError> {
    Ok(Json(
        crate::calm::set_quiet_hours(&state, &auth.user, &hours).await?,
    ))
}

pub async fn digest(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(digest): Json<DigestSettings>,
) -> Result<Json<CalmSettings>, AppError> {
    Ok(Json(
        crate::calm::set_digest(&state, &auth.user, &digest).await?,
    ))
}

pub async fn mentions(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<MentionSetting>,
) -> Result<Json<CalmSettings>, AppError> {
    Ok(Json(
        crate::calm::set_mentions(&state, &auth.user, req.break_through).await?,
    ))
}

pub async fn pause(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<PauseNotifications>,
) -> Result<Json<CalmSettings>, AppError> {
    Ok(Json(
        crate::calm::pause(&state, &auth.user, req.minutes).await?,
    ))
}

pub async fn add_break_through(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(username): Path<String>,
) -> Result<Json<CalmSettings>, AppError> {
    Ok(Json(
        crate::calm::set_break_through(&state, &auth.user, &username, true).await?,
    ))
}

pub async fn remove_break_through(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(username): Path<String>,
) -> Result<Json<CalmSettings>, AppError> {
    Ok(Json(
        crate::calm::set_break_through(&state, &auth.user, &username, false).await?,
    ))
}

/// Show or hide read receipts. Reciprocal: hiding yours hides others' from you.
pub async fn receipts(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(setting): Json<ReceiptSetting>,
) -> Result<StatusCode, AppError> {
    crate::calm::set_receipts(&state, &auth.user, setting.show).await?;
    Ok(StatusCode::NO_CONTENT)
}
