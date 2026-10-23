use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use proto::ServerEvent;
use tokio::sync::mpsc::UnboundedSender;

type Connection = (u64, UnboundedSender<ServerEvent>);

#[derive(Default)]
pub struct Hub {
    next_conn_id: AtomicU64,
    conns: Mutex<HashMap<i64, Vec<Connection>>>,
}

impl Hub {
    pub fn register(&self, user_id: i64, tx: UnboundedSender<ServerEvent>) -> u64 {
        let conn_id = self.next_conn_id.fetch_add(1, Ordering::Relaxed);
        self.conns
            .lock()
            .unwrap()
            .entry(user_id)
            .or_default()
            .push((conn_id, tx));
        conn_id
    }

    pub fn unregister(&self, user_id: i64, conn_id: u64) {
        let mut conns = self.conns.lock().unwrap();
        if let Some(list) = conns.get_mut(&user_id) {
            list.retain(|(id, _)| *id != conn_id);
            if list.is_empty() {
                conns.remove(&user_id);
            }
        }
    }

    pub fn send(&self, user_id: i64, event: &ServerEvent) {
        if let Some(list) = self.conns.lock().unwrap().get(&user_id) {
            for (_, tx) in list {
                let _ = tx.send(event.clone());
            }
        }
    }
}
