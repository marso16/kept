//! Single-use tickets for opening a WebSocket from the browser. Browsers
//! cannot send headers on the WebSocket handshake, so the credential has to go
//! in the URL, where proxies log it; a ticket is worthless once used or after
//! a few seconds, unlike the session token it stands in for.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::auth::{hash_token, new_token};

const TTL: Duration = Duration::from_secs(30);

#[derive(Default)]
pub struct Tickets {
    /// Ticket hash -> (session hash, expiry).
    open: Mutex<HashMap<String, (String, Instant)>>,
}

impl Tickets {
    pub fn issue(&self, session_hash: &str) -> String {
        let ticket = new_token();
        let now = Instant::now();
        let mut open = self.open.lock().unwrap();
        open.retain(|_, (_, expires)| *expires > now);
        open.insert(hash_token(&ticket), (session_hash.to_owned(), now + TTL));
        ticket
    }

    /// The session the ticket was issued for, at most once.
    pub fn redeem(&self, ticket: &str) -> Option<String> {
        let (session, expires) = self.open.lock().unwrap().remove(&hash_token(ticket))?;
        (expires > Instant::now()).then_some(session)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tickets_work_once() {
        let tickets = Tickets::default();
        let ticket = tickets.issue("session-a");
        assert_eq!(tickets.redeem(&ticket).as_deref(), Some("session-a"));
        assert_eq!(tickets.redeem(&ticket), None);
        assert_eq!(tickets.redeem("made-up"), None);
    }
}
