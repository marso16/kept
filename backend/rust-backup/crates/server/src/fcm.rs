//! Notifications for the Android app, through Firebase Cloud Messaging.
//!
//! Each app device registers a random key of its own. The notification is
//! encrypted with it (AES-256-GCM) and sent as data only; the app decrypts
//! and shows it. Google carries the message but cannot read who wrote or
//! what was said, matching what Web Push guarantees in browsers.

use std::time::{Duration, Instant};

use anyhow::{Context, bail};
use openssl::hash::MessageDigest;
use openssl::pkey::{PKey, Private};
use openssl::sign::Signer;
use openssl::symm::{Cipher, encrypt_aead};
use rand_core::{OsRng, RngCore};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::Mutex;

use crate::push::b64url;

const SCOPE: &str = "https://www.googleapis.com/auth/firebase.messaging";

#[derive(Deserialize)]
struct ServiceAccount {
    project_id: String,
    client_email: String,
    private_key: String,
    token_uri: String,
}

pub struct Fcm {
    project_id: String,
    client_email: String,
    key: PKey<Private>,
    token_uri: String,
    http: reqwest::Client,
    /// Google's access token and when to fetch a new one.
    access: Mutex<Option<(String, Instant)>>,
}

impl Fcm {
    /// Reads the service account file named by FCM_SERVICE_ACCOUNT. No
    /// setting means the app gets no notifications (the website still does).
    pub fn from_env() -> anyhow::Result<Option<Self>> {
        let Some(path) = std::env::var("FCM_SERVICE_ACCOUNT")
            .ok()
            .filter(|p| !p.trim().is_empty())
        else {
            return Ok(None);
        };
        let text = std::fs::read_to_string(path.trim())
            .with_context(|| format!("reading FCM_SERVICE_ACCOUNT ({path})"))?;
        let account: ServiceAccount = serde_json::from_str(&text)
            .context("FCM_SERVICE_ACCOUNT is not a service account file")?;
        let key = PKey::private_key_from_pem(account.private_key.as_bytes())
            .context("the service account's private key")?;
        if !account
            .token_uri
            .starts_with("https://oauth2.googleapis.com/")
        {
            bail!("unexpected token_uri in the service account file");
        }
        Ok(Some(Self {
            project_id: account.project_id,
            client_email: account.client_email,
            key,
            token_uri: account.token_uri,
            http: reqwest::Client::new(),
            access: Mutex::new(None),
        }))
    }

    /// A short-lived token for the FCM API, from a JWT signed with the
    /// service account's key. Kept until a few minutes before it expires.
    async fn access_token(&self) -> anyhow::Result<String> {
        let mut access = self.access.lock().await;
        if let Some((token, until)) = access.as_ref()
            && Instant::now() < *until
        {
            return Ok(token.clone());
        }
        let now = crate::db::now_millis() / 1000;
        let header = b64url(br#"{"alg":"RS256","typ":"JWT"}"#);
        let claims = b64url(
            json!({
                "iss": self.client_email,
                "scope": SCOPE,
                "aud": self.token_uri,
                "iat": now,
                "exp": now + 3600,
            })
            .to_string()
            .as_bytes(),
        );
        let unsigned = format!("{header}.{claims}");
        let mut signer = Signer::new(MessageDigest::sha256(), &self.key)?;
        signer.update(unsigned.as_bytes())?;
        let jwt = format!("{unsigned}.{}", b64url(&signer.sign_to_vec()?));

        #[derive(Deserialize)]
        struct Granted {
            access_token: String,
            expires_in: u64,
        }
        let body = format!(
            "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion={jwt}"
        );
        let res = self
            .http
            .post(&self.token_uri)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(body)
            .send()
            .await?;
        let status = res.status();
        let text = res.text().await?;
        if !status.is_success() {
            bail!("Google refused the service account (HTTP {status}): {text}");
        }
        let granted: Granted = serde_json::from_str(&text)?;
        let until = Instant::now() + Duration::from_secs(granted.expires_in.saturating_sub(300));
        *access = Some((granted.access_token.clone(), until));
        Ok(granted.access_token)
    }

    /// Fails unless Google accepts the service account (for `server fcm-check`).
    pub async fn check(&self) -> anyhow::Result<()> {
        self.access_token().await.map(|_| ())
    }

    /// Sends `payload` encrypted for one device. Ok(false) means the app was
    /// uninstalled or its token replaced; forget that device.
    pub async fn send(&self, token: &str, key: &[u8], payload: &[u8]) -> anyhow::Result<bool> {
        let (nonce, sealed) = seal(key, payload)?;
        let message = json!({
            "message": {
                "token": token,
                // Data only: the app shows it after decrypting.
                "data": { "v": "1", "n": nonce, "c": sealed },
                "android": { "priority": "HIGH", "ttl": "86400s" },
            }
        });
        let url = format!(
            "https://fcm.googleapis.com/v1/projects/{}/messages:send",
            self.project_id
        );
        let res = self
            .http
            .post(url)
            .bearer_auth(self.access_token().await?)
            .header("Content-Type", "application/json")
            .body(message.to_string())
            .send()
            .await?;
        let status = res.status().as_u16();
        if (200..300).contains(&status) {
            return Ok(true);
        }
        let text = res.text().await.unwrap_or_default();
        // Gone for good: the app was removed or got a new token.
        if status == 404
            || text.contains("UNREGISTERED")
            || (status == 400 && text.contains("registration token"))
        {
            return Ok(false);
        }
        if status == 401 {
            *self.access.lock().await = None;
        }
        bail!("FCM answered HTTP {status}: {text}")
    }
}

/// AES-256-GCM with a random nonce. Returns the nonce and the ciphertext
/// followed by its tag (what Java's "AES/GCM/NoPadding" expects), base64url.
fn seal(key: &[u8], plain: &[u8]) -> anyhow::Result<(String, String)> {
    if key.len() != 32 {
        bail!("app device keys are 32 bytes");
    }
    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);
    let mut tag = [0u8; 16];
    let mut sealed = encrypt_aead(
        Cipher::aes_256_gcm(),
        key,
        Some(&nonce),
        &[],
        plain,
        &mut tag,
    )?;
    sealed.extend_from_slice(&tag);
    Ok((b64url(&nonce), b64url(&sealed)))
}

#[cfg(test)]
mod tests {
    use openssl::symm::decrypt_aead;

    use super::*;

    /// Reverses base64url without padding, for the test.
    fn unb64(s: &str) -> Vec<u8> {
        let value = |c: u8| match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' => 62,
            _ => 63,
        };
        let mut out = Vec::new();
        let mut acc = 0u32;
        let mut bits = 0;
        for c in s.bytes() {
            acc = (acc << 6) | u32::from(value(c));
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                out.push((acc >> bits) as u8);
            }
        }
        out
    }

    #[test]
    fn sealed_notifications_open_with_the_device_key_only() {
        let key = [7u8; 32];
        let (nonce, sealed) = seal(&key, b"{\"title\":\"Sam\"}").unwrap();
        let (nonce, sealed) = (unb64(&nonce), unb64(&sealed));
        let (data, tag) = sealed.split_at(sealed.len() - 16);
        let plain =
            decrypt_aead(Cipher::aes_256_gcm(), &key, Some(&nonce), &[], data, tag).unwrap();
        assert_eq!(plain, b"{\"title\":\"Sam\"}");
        let other = [8u8; 32];
        assert!(decrypt_aead(Cipher::aes_256_gcm(), &other, Some(&nonce), &[], data, tag).is_err());
        assert!(seal(&[0u8; 16], b"x").is_err());
    }
}
