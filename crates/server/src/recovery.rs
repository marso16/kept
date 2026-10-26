//! Recovery codes: one-time codes, shown once, that let someone who forgot
//! their password set a new one. Nothing personal (email, phone) is needed.
//!
//! Accounts with end-to-end keys make their codes on the device: the server
//! gets, per code, a verifier derived from it and the private key locked with
//! it, so recovering keeps every message readable. Older accounts' codes are
//! made here.

use rand_core::{OsRng, RngCore};

use crate::AppState;
use crate::auth::{AuthUser, LOGIN_WINDOW, check_new_password, hash_password, hash_token};
use crate::db::User;
use crate::error::AppError;

pub const CODE_COUNT: usize = 10;
/// Wrong codes allowed per username before recovery is locked for a while.
const RECOVER_FAILURES: usize = 5;
/// No 0/o, 1/l/i: easy to read back from paper.
const ALPHABET: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";

/// A code like "k7wq-m3np-xc2h": 12 random characters, about 59 bits.
fn new_code() -> String {
    let chars: Vec<char> = (0..12)
        .map(|_| ALPHABET[OsRng.next_u32() as usize % ALPHABET.len()] as char)
        .collect();
    chars
        .chunks(4)
        .map(|c| c.iter().collect::<String>())
        .collect::<Vec<_>>()
        .join("-")
}

/// Codes are compared without case, spaces or dashes.
pub(crate) fn hash_code(code: &str) -> String {
    let plain: String = code
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    hash_token(&plain)
}

/// Makes a fresh set of codes for the user; the old ones stop working.
pub async fn issue(state: &AppState, user_id: i64) -> Result<Vec<String>, AppError> {
    let codes: Vec<String> = (0..CODE_COUNT).map(|_| new_code()).collect();
    let hashes: Vec<String> = codes.iter().map(|c| hash_code(c)).collect();
    state.db.set_recovery_codes(user_id, &hashes).await?;
    Ok(codes)
}

/// New codes from Profile; asks for the password first. Accounts with keys
/// bring codes made on the device (`made`), and nothing is returned.
pub async fn regenerate(
    state: &AppState,
    auth: &AuthUser,
    password: &str,
    made: &[proto::RecoveryKey],
) -> Result<Vec<String>, AppError> {
    crate::account::confirm_password(state, &auth.user, password).await?;
    let (kdf, ..) = state.db.account_keys(auth.user.id).await?;
    if kdf == "legacy" {
        return issue(state, auth.user.id).await;
    }
    if made.is_empty() || made.len() > 20 {
        return Err(AppError::BadRequest(
            "make the codes on this device (update Kept)".into(),
        ));
    }
    let rows: Vec<(String, String)> = made
        .iter()
        .map(|r| (hash_code(&r.verifier), r.key_box.clone()))
        .collect();
    state.db.set_recovery_keys(auth.user.id, &rows).await?;
    Ok(Vec::new())
}

fn recover_key(username: &str) -> String {
    format!("recover:{}", username.to_lowercase())
}

/// Step one for accounts with keys: the private key locked with this code,
/// so the device can open it. The code is not used up yet.
pub async fn locked_key(
    state: &AppState,
    username: &str,
    code: &str,
) -> Result<proto::RecoverKey, AppError> {
    let key = recover_key(username);
    if state
        .limiter
        .is_limited(&key, RECOVER_FAILURES, LOGIN_WINDOW)
    {
        return Err(AppError::TooManyRequests);
    }
    let found = match state.db.user_by_name(username).await? {
        Some(user) => state.db.recovery_box(user.id, &hash_code(code)).await?,
        None => None,
    };
    let Some(key_box) = found else {
        state.limiter.record(&key);
        return Err(AppError::Forbidden(
            "that username and code do not match".into(),
        ));
    };
    Ok(proto::RecoverKey {
        key_box,
        salt: None,
    })
}

/// Uses a code to set a new password. Every device is signed out, since
/// whoever had the old password may still be signed in somewhere.
/// The private key locked again with the new password (accounts with keys).
pub struct NewBox<'a> {
    pub salt: &'a str,
    pub key_box: &'a str,
}

pub async fn recover(
    state: &AppState,
    username: &str,
    code: &str,
    new_password: &str,
    new_box: Option<NewBox<'_>>,
) -> Result<User, AppError> {
    check_new_password(new_password)?;
    let key = recover_key(username);
    if state
        .limiter
        .is_limited(&key, RECOVER_FAILURES, LOGIN_WINDOW)
    {
        return Err(AppError::TooManyRequests);
    }
    let user = state.db.user_by_name(username).await?;
    let taken = match &user {
        Some(user) => {
            state
                .db
                .take_recovery_code(user.id, &hash_code(code))
                .await?
        }
        None => false,
    };
    let (Some(user), true) = (user, taken) else {
        state.limiter.record(&key);
        return Err(AppError::Forbidden(
            "that username and code do not match".into(),
        ));
    };
    if state.db.is_suspended(user.id).await? {
        return Err(AppError::Forbidden("this account is suspended".into()));
    }
    let (kdf, ..) = state.db.account_keys(user.id).await?;
    let new = new_password.to_owned();
    let hash = tokio::task::spawn_blocking(move || hash_password(&new)).await??;
    if kdf == "legacy" {
        state.db.set_password(user.id, &hash).await?;
    } else {
        let Some(new_box) = new_box else {
            return Err(AppError::BadRequest(
                "update Kept to recover this account".into(),
            ));
        };
        state
            .db
            .set_password_and_box(user.id, &hash, new_box.salt, new_box.key_box)
            .await?;
    }
    state.db.delete_all_sessions(user.id).await?;
    state.hub.sign_out(user.id, None);
    tracing::info!(username = %user.username, "recovered with a code");
    Ok(user)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_look_right_and_match_loosely() {
        let code = new_code();
        assert_eq!(code.len(), 14);
        assert_eq!(code.matches('-').count(), 2);
        assert_eq!(hash_code(&code), hash_code(&code.to_uppercase()));
        assert_eq!(hash_code(&code), hash_code(&code.replace('-', " ")));
        assert_ne!(hash_code(&code), hash_code(&new_code()));
    }
}
