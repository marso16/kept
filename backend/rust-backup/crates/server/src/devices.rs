//! Signed-in devices: a readable name for each session, the list in Profile,
//! and signing in a computer from a phone (a QR code or a typed code).
//!
//! Signing in with the phone: the computer asks for a code (and a secret it
//! keeps), shows the code as a QR code and as text, and asks every couple of
//! seconds whether it was approved. The phone, already signed in, sees which
//! browser is asking and approves; the computer's next ask returns a new
//! session. Codes live in memory for a few minutes and work once.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use proto::Device;
use rand_core::{OsRng, RngCore};

use crate::AppState;
use crate::auth::{AuthUser, hash_token, new_token};
use crate::db::User;
use crate::error::AppError;

/// A readable name for the device behind a User-Agent header.
pub fn label(user_agent: &str) -> String {
    let ua = user_agent;
    let os = if ua.contains("Android") {
        "Android"
    } else if ua.contains("iPhone") {
        "iPhone"
    } else if ua.contains("iPad") {
        "iPad"
    } else if ua.contains("Windows") {
        "Windows"
    } else if ua.contains("Mac OS X") || ua.contains("Macintosh") {
        "Mac"
    } else if ua.contains("CrOS") {
        "ChromeOS"
    } else if ua.contains("Linux") {
        "Linux"
    } else {
        ""
    };
    // The Android app is a web view: "; wv)" in its User-Agent.
    if ua.contains("Android") && ua.contains("; wv)") {
        return "Kept app on Android".into();
    }
    let browser = if ua.contains("Edg/") {
        "Edge"
    } else if ua.contains("OPR/") {
        "Opera"
    } else if ua.contains("Firefox/") {
        "Firefox"
    } else if ua.contains("Chrome/") {
        "Chrome"
    } else if ua.contains("Safari/") {
        "Safari"
    } else {
        ""
    };
    match (browser, os) {
        ("", "") => "Unknown device".into(),
        ("", os) => format!("A device on {os}"),
        (browser, "") => browser.into(),
        (browser, os) => format!("{browser} on {os}"),
    }
}

/// Session hashes are long; the first 16 characters name a device well enough.
fn device_id(token_hash: &str) -> String {
    token_hash.chars().take(16).collect()
}

pub async fn list(state: &AppState, auth: &AuthUser) -> Result<Vec<Device>, AppError> {
    Ok(state
        .db
        .sessions_of(auth.user.id)
        .await?
        .into_iter()
        .map(|(hash, label, signed_in_at, last_seen)| Device {
            id: device_id(&hash),
            current: hash == auth.token_hash,
            label: if label.is_empty() {
                "A device".into()
            } else {
                label
            },
            signed_in_at,
            last_seen,
        })
        .collect())
}

/// Signs out one of my devices (not this one: that is "Sign out").
pub async fn sign_out(state: &AppState, auth: &AuthUser, id: &str) -> Result<(), AppError> {
    let sessions = state.db.sessions_of(auth.user.id).await?;
    let Some((hash, ..)) = sessions
        .into_iter()
        .find(|(hash, ..)| device_id(hash) == id && *hash != auth.token_hash)
    else {
        return Err(AppError::NotFound("no such device".into()));
    };
    state.db.delete_session(&hash).await?;
    state.hub.sign_out_session(auth.user.id, &hash);
    Ok(())
}

// ---------- signing in with the phone ----------

const LINK_TTL: Duration = Duration::from_secs(3 * 60);
/// Most computers waiting at once; more is someone filling memory.
const MAX_WAITING: usize = 500;
/// Wrong codes a signed-in person may type before waiting a while.
const APPROVE_FAILURES: usize = 10;
const APPROVE_WINDOW: Duration = Duration::from_secs(15 * 60);
/// No 0/O, 1/I/L: easy to read off a screen and type on a phone.
const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";

struct Waiting {
    secret_hash: String,
    /// The computer's browser, shown on the phone.
    device: String,
    /// The computer's one-time public key; the code is derived from it.
    public_key: Option<String>,
    expires: Instant,
    /// Set by the phone: who signs in, and their private key locked for
    /// the computer's one-time key.
    approved: Option<(User, Option<String>)>,
}

#[derive(Default)]
pub struct Links {
    open: Mutex<HashMap<String, Waiting>>,
}

/// "K7WQM3NP": 8 characters, shown as "K7WQ-M3NP".
fn new_code() -> String {
    (0..8)
        .map(|_| CODE_ALPHABET[OsRng.next_u32() as usize % CODE_ALPHABET.len()] as char)
        .collect()
}

/// The code for a computer's one-time public key: the phone derives it too,
/// so it knows the key it locks its private key for is that computer's.
/// (Same as codeFor() in frontend/src/crypto.ts.)
pub fn code_for_key(public_key: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(public_key.as_bytes())
        .iter()
        .take(8)
        .map(|b| CODE_ALPHABET[*b as usize % CODE_ALPHABET.len()] as char)
        .collect()
}

/// Codes are compared without case, spaces or dashes.
fn normalise(code: &str) -> String {
    code.chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

/// What the computer's ask returns.
pub enum Poll {
    Waiting,
    /// Who signs in, the computer's name, and their private key locked for it.
    Approved(User, String, Option<String>),
    Gone,
}

impl Links {
    /// A new code for a computer; returns (code, secret). With a one-time
    /// public key, the code is derived from it.
    pub fn start(
        &self,
        device: String,
        public_key: Option<String>,
    ) -> Result<(String, String), AppError> {
        let now = Instant::now();
        let mut open = self.open.lock().unwrap();
        open.retain(|_, w| w.expires > now);
        if open.len() >= MAX_WAITING {
            return Err(AppError::TooManyRequests);
        }
        let code = match &public_key {
            Some(key) => {
                let code = code_for_key(key);
                if open.contains_key(&code) {
                    return Err(AppError::Conflict(
                        "make a new one-time key and try again".into(),
                    ));
                }
                code
            }
            None => {
                let mut code = new_code();
                while open.contains_key(&code) {
                    code = new_code();
                }
                code
            }
        };
        let secret = new_token();
        open.insert(
            code.clone(),
            Waiting {
                secret_hash: hash_token(&secret),
                device,
                public_key,
                expires: now + LINK_TTL,
                approved: None,
            },
        );
        Ok((code, secret))
    }

    /// Which browser is asking (and its one-time key), if the code is live
    /// and not yet approved.
    pub fn device(&self, code: &str) -> Option<(String, Option<String>)> {
        let open = self.open.lock().unwrap();
        open.get(&normalise(code))
            .filter(|w| w.expires > Instant::now() && w.approved.is_none())
            .map(|w| (w.device.clone(), w.public_key.clone()))
    }

    pub fn approve(&self, code: &str, user: &User, key_box: Option<String>) -> bool {
        let mut open = self.open.lock().unwrap();
        match open.get_mut(&normalise(code)) {
            Some(w) if w.expires > Instant::now() && w.approved.is_none() => {
                w.approved = Some((user.clone(), key_box));
                true
            }
            _ => false,
        }
    }

    pub fn decline(&self, code: &str) {
        self.open.lock().unwrap().remove(&normalise(code));
    }

    /// The computer asking; an approved code is used up by this.
    pub fn poll(&self, code: &str, secret: &str) -> Poll {
        let code = normalise(code);
        let mut open = self.open.lock().unwrap();
        let Some(w) = open.get(&code) else {
            return Poll::Gone;
        };
        if w.secret_hash != hash_token(secret) {
            return Poll::Gone;
        }
        if w.expires <= Instant::now() {
            open.remove(&code);
            return Poll::Gone;
        }
        if w.approved.is_none() {
            return Poll::Waiting;
        }
        let w = open.remove(&code).expect("checked above");
        let (user, key_box) = w.approved.expect("checked above");
        Poll::Approved(user, w.device, key_box)
    }
}

/// The phone checks the code before showing "Sign in on this computer?".
pub fn peek(
    state: &AppState,
    auth: &AuthUser,
    code: &str,
) -> Result<(String, Option<String>), AppError> {
    let key = format!("link:{}", auth.user.id);
    if state
        .limiter
        .is_limited(&key, APPROVE_FAILURES, APPROVE_WINDOW)
    {
        return Err(AppError::TooManyRequests);
    }
    state.device_links.device(code).ok_or_else(|| {
        state.limiter.record(&key);
        AppError::BadRequest(
            "that code is not right, or it expired. Get a new one on the computer.".into(),
        )
    })
}

pub fn approve(
    state: &AppState,
    auth: &AuthUser,
    code: &str,
    key_box: Option<String>,
) -> Result<(), AppError> {
    let (_, public_key) = peek(state, auth, code)?;
    if public_key.is_some() && key_box.as_deref().is_none_or(|b| b.len() > 4096) {
        return Err(AppError::BadRequest(
            "the computer needs your key: update Kept on this phone".into(),
        ));
    }
    if !state.device_links.approve(code, &auth.user, key_box) {
        return Err(AppError::BadRequest(
            "that code expired. Get a new one on the computer.".into(),
        ));
    }
    tracing::info!(username = %auth.user.username, "approved a computer");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_name_the_browser_and_system() {
        let chrome_win = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
        let safari_iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
        let app = "Mozilla/5.0 (Linux; Android 15; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36";
        let edge_mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Edg/130.0";
        let firefox_linux =
            "Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0";
        assert_eq!(label(chrome_win), "Chrome on Windows");
        assert_eq!(label(safari_iphone), "Safari on iPhone");
        assert_eq!(label(app), "Kept app on Android");
        assert_eq!(label(edge_mac), "Edge on Mac");
        assert_eq!(label(firefox_linux), "Firefox on Linux");
        assert_eq!(label(""), "Unknown device");
    }

    #[test]
    fn a_code_signs_in_once_and_only_with_the_secret() {
        let links = Links::default();
        let (code, secret) = links.start("Chrome on Windows".into(), None).unwrap();
        assert!(matches!(links.poll(&code, &secret), Poll::Waiting));
        assert!(matches!(links.poll(&code, "wrong"), Poll::Gone));
        let typed = format!("{}-{}", &code[..4], &code[4..]).to_lowercase();
        assert_eq!(
            links.device(&typed).map(|d| d.0).as_deref(),
            Some("Chrome on Windows")
        );
        let me = User {
            id: 1,
            username: "ana".into(),
        };
        assert!(links.approve(&typed, &me, Some("box".into())));
        assert!(!links.approve(&code, &me, None));
        assert!(links.device(&code).is_none());
        assert!(matches!(
            links.poll(&code, &secret),
            Poll::Approved(u, _, Some(b)) if u.id == 1 && b == "box"
        ));
        assert!(matches!(links.poll(&code, &secret), Poll::Gone));
    }

    #[test]
    fn a_one_time_key_decides_the_code() {
        let links = Links::default();
        let (code, _) = links.start("Edge".into(), Some("the-key".into())).unwrap();
        assert_eq!(code, code_for_key("the-key"));
        assert_eq!(code.len(), 8);
        // The same key twice at once is refused.
        assert!(links.start("Edge".into(), Some("the-key".into())).is_err());
        assert_eq!(links.device(&code).unwrap().1.as_deref(), Some("the-key"));
    }

    #[test]
    fn codes_match_the_web_app() {
        // codeFor("the-key") in frontend/src/crypto.ts gives the same.
        assert_eq!(code_for_key("the-key"), "VGDVWYFM");
    }

    #[test]
    fn a_declined_code_is_gone() {
        let links = Links::default();
        let (code, secret) = links.start("Firefox".into(), None).unwrap();
        links.decline(&code);
        assert!(matches!(links.poll(&code, &secret), Poll::Gone));
    }
}
