//! Short-lived signed links to files, so the browser can download and show
//! them itself (with progress and streaming) without sending the login token.

use hmac::{Hmac, Mac};
use rand_core::{OsRng, RngCore};
use sha2::Sha256;

/// Originals: long enough to start a download, short enough that a leaked
/// link is soon useless.
const FILE_TTL_SECS: i64 = 5 * 60;
/// Thumbnails stay on screen longer and are small.
const THUMB_TTL_SECS: i64 = 60 * 60;

pub struct LinkSigner {
    key: [u8; 32],
}

fn now_secs() -> i64 {
    crate::db::now_millis() / 1000
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

impl LinkSigner {
    /// A fresh key per server start: links stop working after a restart,
    /// and the app simply asks for new ones.
    pub fn random() -> Self {
        let mut key = [0u8; 32];
        OsRng.fill_bytes(&mut key);
        Self { key }
    }

    fn mac(&self, id: i64, thumb: bool, expires: i64) -> Hmac<Sha256> {
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.key).expect("HMAC takes any key size");
        mac.update(format!("file:{id}:{thumb}:{expires}").as_bytes());
        mac
    }

    /// A relative URL the browser can load directly.
    pub fn link(&self, id: i64, thumb: bool) -> String {
        let ttl = if thumb { THUMB_TTL_SECS } else { FILE_TTL_SECS };
        let expires = now_secs() + ttl;
        let sig = hex(&self.mac(id, thumb, expires).finalize().into_bytes());
        format!("/files/{id}?thumb={thumb}&expires={expires}&sig={sig}")
    }

    /// Checks the signature (in constant time) and that the link has not expired.
    pub fn verify(&self, id: i64, thumb: bool, expires: i64, sig: &str) -> bool {
        expires >= now_secs()
            && unhex(sig).is_some_and(|sig| self.mac(id, thumb, expires).verify_slice(&sig).is_ok())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parts(link: &str) -> (i64, String) {
        let query = link.split_once('?').unwrap().1;
        let get = |k: &str| {
            query
                .split('&')
                .find_map(|kv| kv.strip_prefix(&format!("{k}=")))
                .unwrap()
                .to_owned()
        };
        (get("expires").parse().unwrap(), get("sig"))
    }

    #[test]
    fn links_verify_only_for_the_same_file() {
        let signer = LinkSigner::random();
        let (expires, sig) = parts(&signer.link(7, false));
        assert!(signer.verify(7, false, expires, &sig));
        assert!(!signer.verify(8, false, expires, &sig));
        assert!(!signer.verify(7, true, expires, &sig));
        assert!(!signer.verify(7, false, expires + 1, &sig));
        assert!(!signer.verify(7, false, expires, "zz"));
        assert!(!LinkSigner::random().verify(7, false, expires, &sig));
    }

    #[test]
    fn expired_links_fail() {
        let signer = LinkSigner::random();
        let past = now_secs() - 1;
        let sig = hex(&signer.mac(1, false, past).finalize().into_bytes());
        assert!(!signer.verify(1, false, past, &sig));
    }
}
