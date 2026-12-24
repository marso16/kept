use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use proto::ServerEvent;
use tokio::sync::mpsc::UnboundedSender;

struct Connection {
    id: u64,
    /// The session (device) this connection signed in with.
    session: String,
    tx: UnboundedSender<ServerEvent>,
}

#[derive(Default)]
pub struct Hub {
    next_conn_id: AtomicU64,
    conns: Mutex<HashMap<i64, Vec<Connection>>>,
}

impl Hub {
    /// Returns the connection id and whether this is the user's first live connection.
    pub fn register(
        &self,
        user_id: i64,
        session: &str,
        tx: UnboundedSender<ServerEvent>,
    ) -> (u64, bool) {
        let id = self.next_conn_id.fetch_add(1, Ordering::Relaxed);
        let mut conns = self.conns.lock().unwrap();
        let list = conns.entry(user_id).or_default();
        list.push(Connection {
            id,
            session: session.to_owned(),
            tx,
        });
        (id, list.len() == 1)
    }

    /// Returns whether that was the user's last live connection.
    pub fn unregister(&self, user_id: i64, conn_id: u64) -> bool {
        let mut conns = self.conns.lock().unwrap();
        let Some(list) = conns.get_mut(&user_id) else {
            return false;
        };
        list.retain(|c| c.id != conn_id);
        if list.is_empty() {
            conns.remove(&user_id);
            return true;
        }
        false
    }

    pub fn is_online(&self, user_id: i64) -> bool {
        self.conns.lock().unwrap().contains_key(&user_id)
    }

    pub fn send(&self, user_id: i64, event: &ServerEvent) {
        if let Some(list) = self.conns.lock().unwrap().get(&user_id) {
            for c in list {
                let _ = c.tx.send(event.clone());
            }
        }
    }

    /// Tells the user's open connections, except those of session `keep`, that
    /// they were signed out.
    /// Tells one device (session) it was signed out.
    pub fn sign_out_session(&self, user_id: i64, session: &str) {
        if let Some(list) = self.conns.lock().unwrap().get(&user_id) {
            for c in list.iter().filter(|c| c.session == session) {
                let _ = c.tx.send(ServerEvent::SignedOut);
            }
        }
    }

    pub fn sign_out(&self, user_id: i64, keep: Option<&str>) {
        if let Some(list) = self.conns.lock().unwrap().get(&user_id) {
            for c in list.iter().filter(|c| Some(c.session.as_str()) != keep) {
                let _ = c.tx.send(ServerEvent::SignedOut);
            }
        }
    }
}
