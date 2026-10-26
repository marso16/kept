//! Notifications that reach a device even when Kept is closed: Web Push for
//! browsers, and Firebase for the Android app (see fcm.rs). Payloads are
//! encrypted for each device, so neither push service can read them.

use anyhow::{Context, anyhow, bail};
use serde::Serialize;
use web_push::{
    ContentEncoding, PartialVapidSignatureBuilder, SubscriptionInfo, Urgency,
    VapidSignatureBuilder, WebPushMessageBuilder, request_builder,
};

use crate::AppState;
use crate::db::PushTarget;

/// The browser push services. The server only ever posts to these, so a
/// made-up subscription cannot point it at other (or internal) addresses.
const PUSH_HOSTS: &[&str] = &[
    "fcm.googleapis.com",
    "push.services.mozilla.com",
    "push.apple.com",
    "notify.windows.com",
];

pub fn allowed_endpoint(endpoint: &str) -> bool {
    let Some(rest) = endpoint.strip_prefix("https://") else {
        return false;
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if endpoint.len() > 2048 || host.contains([':', '@']) {
        return false;
    }
    PUSH_HOSTS
        .iter()
        .any(|h| host == *h || host.ends_with(&format!(".{h}")))
}

/// Base64url without padding, as Web Push uses for keys.
pub fn b64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().fold(0u32, |n, &b| (n << 8) | u32::from(b)) << (8 * (3 - chunk.len()));
        for i in 0..=chunk.len() {
            out.push(ALPHABET[(n >> (18 - 6 * i) & 63) as usize] as char);
        }
    }
    out
}

/// A random VAPID private key, for `server gen-vapid`.
pub fn generate_key() -> String {
    use rand_core::{OsRng, RngCore};
    loop {
        let mut bytes = [0u8; 32];
        OsRng.fill_bytes(&mut bytes);
        let key = b64url(&bytes);
        // Almost every 32 random bytes is a valid P-256 key; retry the rare miss.
        if VapidSignatureBuilder::from_base64_no_sub(&key).is_ok() {
            return key;
        }
    }
}

#[derive(Serialize, Clone, Default)]
pub struct Notification {
    pub title: String,
    pub body: String,
    /// Notifications with the same tag replace each other (one per chat).
    pub tag: String,
    /// Opened when the notification is clicked.
    pub url: String,
    /// A sealed message, for browsers to open and show (after `prefix`,
    /// such as "ana: " in groups) instead of `body`. Never sent to the app.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sealed: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
}

pub struct Push {
    vapid: PartialVapidSignatureBuilder,
    public_key: String,
    subject: String,
    http: reqwest::Client,
}

impl Push {
    /// Reads VAPID_PRIVATE_KEY (from `server gen-vapid`) and VAPID_SUBJECT
    /// (defaults to https://HOST). No key means push is switched off.
    pub fn from_env() -> anyhow::Result<Option<Self>> {
        let var = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
        let Some(key) = var("VAPID_PRIVATE_KEY") else {
            return Ok(None);
        };
        let vapid = VapidSignatureBuilder::from_base64_no_sub(key.trim())
            .map_err(|e| anyhow!("VAPID_PRIVATE_KEY is not valid: {e}"))?;
        let subject = match (var("VAPID_SUBJECT"), var("HOST")) {
            (Some(subject), _) => subject,
            (None, Some(host)) => format!("https://{host}"),
            (None, None) => bail!("set VAPID_SUBJECT (e.g. mailto:you@example.com) or HOST"),
        };
        Ok(Some(Self {
            public_key: b64url(&vapid.get_public_key()),
            vapid,
            subject,
            http: reqwest::Client::new(),
        }))
    }

    pub fn public_key(&self) -> &str {
        &self.public_key
    }

    /// Ok(false) means the browser unsubscribed; forget that subscription.
    async fn send(&self, target: &PushTarget, payload: &[u8]) -> anyhow::Result<bool> {
        let info = SubscriptionInfo::new(
            target.endpoint.as_str(),
            target.p256dh.as_str(),
            target.auth.as_str(),
        );
        let mut signature = self.vapid.clone().add_sub_info(&info);
        signature.add_claim("sub", self.subject.as_str());
        let mut message = WebPushMessageBuilder::new(&info);
        message.set_payload(ContentEncoding::Aes128Gcm, payload);
        message.set_vapid_signature(signature.build().context("signing push")?);
        message.set_ttl(24 * 60 * 60);
        message.set_urgency(Urgency::High);
        let request =
            request_builder::build_request::<Vec<u8>>(message.build().context("building push")?);

        let mut post = self.http.post(request.uri().to_string());
        for (name, value) in request.headers() {
            post = post.header(name.as_str(), value.as_bytes());
        }
        let status = post
            .body(request.into_body())
            .send()
            .await?
            .status()
            .as_u16();
        match status {
            200..=299 => Ok(true),
            404 | 410 => Ok(false),
            _ => bail!("push service answered HTTP {status}"),
        }
    }
}

/// Sends `note` to every device of `users` that turned notifications on, in
/// the background. Browsers and the app skip it if Kept is already on screen.
pub fn notify(state: &AppState, users: Vec<i64>, note: Notification) {
    if users.is_empty() {
        return;
    }
    let payload = serde_json::to_vec(&note).expect("notification serializes");
    // The app cannot open sealed text in the background (and FCM payloads are small).
    let app = Notification {
        sealed: None,
        prefix: None,
        ..note
    };
    let app_payload = serde_json::to_vec(&app).expect("notification serializes");
    notify_app(state, users.clone(), app_payload);
    notify_web(state, users, payload);
}

/// Sends `payload` (JSON) to the Android app devices of `users`, encrypted
/// for each. The app shows messages, rings for calls, and stops ringing on
/// a call's end.
pub fn notify_app(state: &AppState, users: Vec<i64>, payload: Vec<u8>) {
    if let Some(fcm) = state.fcm.clone() {
        if users.is_empty() {
            return;
        }
        let db = state.db.clone();
        tokio::spawn(async move {
            let devices = match db.app_targets(&users).await {
                Ok(devices) => devices,
                Err(e) => {
                    tracing::warn!("loading app devices: {e}");
                    return;
                }
            };
            for device in devices {
                match fcm.send(&device.token, &device.key, &payload).await {
                    Ok(true) => {}
                    Ok(false) => {
                        if let Err(e) = db.forget_app_token(&device.token).await {
                            tracing::warn!("forgetting app device: {e}");
                        }
                    }
                    Err(e) => tracing::warn!("app notification to user {}: {e:#}", device.user_id),
                }
            }
        });
    }
}

/// Sends `payload` (a serialized Notification) to the browsers of `users`.
pub fn notify_web(state: &AppState, users: Vec<i64>, payload: Vec<u8>) {
    if users.is_empty() {
        return;
    }
    let Some(push) = state.push.clone() else {
        return;
    };
    let db = state.db.clone();
    tokio::spawn(async move {
        let targets = match db.push_targets(&users).await {
            Ok(targets) => targets,
            Err(e) => {
                tracing::warn!("loading push subscriptions: {e}");
                return;
            }
        };
        for target in targets {
            match push.send(&target, &payload).await {
                Ok(true) => {}
                Ok(false) => {
                    if let Err(e) = db.forget_push_endpoint(&target.endpoint).await {
                        tracing::warn!("forgetting push subscription: {e}");
                    }
                }
                Err(e) => tracing::warn!("push to user {}: {e:#}", target.user_id),
            }
        }
    });
}

/// Short preview text for a notification.
pub fn preview(text: &str) -> String {
    let line = text.lines().next().unwrap_or("").trim();
    if line.chars().count() > 120 {
        format!("{}...", line.chars().take(117).collect::<String>())
    } else {
        line.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_real_push_services_are_allowed() {
        assert!(allowed_endpoint("https://fcm.googleapis.com/fcm/send/abc"));
        assert!(allowed_endpoint(
            "https://updates.push.services.mozilla.com/wpush/v2/x"
        ));
        assert!(allowed_endpoint("https://web.push.apple.com/QG9"));
        assert!(allowed_endpoint(
            "https://wns2-db5p.notify.windows.com/w/?token=x"
        ));
        assert!(!allowed_endpoint("http://fcm.googleapis.com/x"));
        assert!(!allowed_endpoint("https://127.0.0.1:8090/api"));
        assert!(!allowed_endpoint(
            "https://evilfcm.googleapis.com.attacker.net/x"
        ));
        assert!(!allowed_endpoint(
            "https://fcm.googleapis.com@attacker.net/x"
        ));
        assert!(!allowed_endpoint("https://fcm.googleapis.com:8443/x"));
    }

    #[test]
    fn base64url_matches_known_values() {
        assert_eq!(b64url(b""), "");
        assert_eq!(b64url(b"f"), "Zg");
        assert_eq!(b64url(b"fo"), "Zm8");
        assert_eq!(b64url(b"foo"), "Zm9v");
        assert_eq!(b64url(&[0xfb, 0xff]), "-_8");
    }

    #[test]
    fn generated_keys_are_valid() {
        let key = generate_key();
        assert_eq!(key.len(), 43);
        assert!(VapidSignatureBuilder::from_base64_no_sub(&key).is_ok());
    }
}
