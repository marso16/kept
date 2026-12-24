use argon2::Argon2;
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use axum::extract::FromRequestParts;
use axum::http::header::AUTHORIZATION;
use axum::http::request::Parts;
use rand_core::{OsRng, RngCore};
use sha2::{Digest, Sha256};

use crate::AppState;
use crate::db::User;
use crate::error::AppError;

/// Failed password attempts allowed per username before it is locked for a while.
pub const LOGIN_FAILURES: usize = 10;
pub const LOGIN_WINDOW: std::time::Duration = std::time::Duration::from_secs(15 * 60);

/// Rate-limit key shared by sign-in and every other password check.
pub fn login_key(username: &str) -> String {
    format!("login:{}", username.to_lowercase())
}

pub fn check_new_password(password: &str) -> Result<(), AppError> {
    if password.chars().count() < 8 {
        return Err(AppError::BadRequest(
            "password must be at least 8 characters".into(),
        ));
    }
    Ok(())
}

pub fn hash_password(password: &str) -> anyhow::Result<String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|e| anyhow::anyhow!("hashing password: {e}"))
}

pub fn verify_password(password: &str, hash: &str) -> bool {
    PasswordHash::new(hash)
        .map(|parsed| {
            Argon2::default()
                .verify_password(password.as_bytes(), &parsed)
                .is_ok()
        })
        .unwrap_or(false)
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn new_token() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    to_hex(&bytes)
}

/// Random number for the "name.NNNN" handle.
pub fn new_discriminator() -> i16 {
    (OsRng.next_u32() % 10_000) as i16
}

/// Random invite code, without characters that are easy to confuse (0/O, 1/l/I).
pub fn new_invite_code() -> String {
    const ALPHABET: &[u8] = b"abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    (0..10)
        .map(|_| ALPHABET[OsRng.next_u32() as usize % ALPHABET.len()] as char)
        .collect()
}

pub fn hash_token(token: &str) -> String {
    to_hex(&Sha256::digest(token.as_bytes()))
}

pub struct AuthUser {
    pub user: User,
    pub token_hash: String,
}

impl AuthUser {
    pub async fn from_token(state: &AppState, token: &str) -> Result<Self, AppError> {
        let token_hash = hash_token(token);
        let user = state
            .db
            .user_by_session(&token_hash)
            .await?
            .ok_or(AppError::Unauthorized)?;
        Ok(AuthUser { user, token_hash })
    }
}

pub fn bearer_token(parts: &Parts) -> Option<&str> {
    parts
        .headers
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let token = bearer_token(parts).ok_or(AppError::Unauthorized)?;
        AuthUser::from_token(state, token).await
    }
}
