pub mod account;
pub mod attachments;
pub mod auth;
pub mod avatars;
pub mod backup;
pub mod calls;
pub mod calm;
pub mod chat;
pub mod contacts;
pub mod conversations;
pub mod db;
pub mod devices;
pub mod e2e;
pub mod error;
pub mod fade;
pub mod fcm;
pub mod groupcalls;
pub mod hub;
pub mod limiter;
pub mod links;
pub mod locations;
pub mod maintenance;
pub mod polls;
pub mod presence;
pub mod push;
pub mod recovery;
pub mod reports;
mod routes;
pub mod scheduled;
pub mod search;
pub mod storage;
mod thumbs;
pub mod tickets;
pub mod video;
mod web;

use std::collections::HashSet;
use std::sync::Arc;

use calls::{Calls, IceConfig};
use db::Db;
use fcm::Fcm;
use groupcalls::GroupCalls;
use hub::Hub;
use limiter::RateLimiter;
use links::LinkSigner;
use push::Push;
use storage::Storage;
use tickets::Tickets;

pub use routes::router;

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Db>,
    pub hub: Arc<Hub>,
    pub limiter: Arc<RateLimiter>,
    /// Attachments are switched off when no storage is configured.
    pub storage: Option<Arc<Storage>>,
    /// Push notifications are switched off without a VAPID key.
    pub push: Option<Arc<Push>>,
    /// Android app notifications, switched off without FCM_SERVICE_ACCOUNT.
    pub fcm: Option<Arc<Fcm>>,
    /// Lowercase usernames allowed to review reports (ADMIN_USERS).
    pub admins: Arc<HashSet<String>>,
    /// Signs short-lived file links.
    pub links: Arc<LinkSigner>,
    /// Single-use tickets for browser WebSockets.
    pub tickets: Arc<Tickets>,
    /// Computers waiting to be signed in from a phone.
    pub device_links: Arc<devices::Links>,
    /// One-to-one calls in progress.
    pub calls: Arc<Calls>,
    /// Group calls in progress, by conversation.
    pub group_calls: Arc<GroupCalls>,
    /// STUN/TURN servers handed to browsers for calls.
    pub ice: Arc<IceConfig>,
}

impl AppState {
    pub fn new(
        db: Db,
        storage: Option<Storage>,
        push: Option<Push>,
        admins: HashSet<String>,
    ) -> Self {
        Self {
            db: Arc::new(db),
            hub: Arc::new(Hub::default()),
            limiter: Arc::new(RateLimiter::default()),
            storage: storage.map(Arc::new),
            push: push.map(Arc::new),
            fcm: None,
            admins: Arc::new(admins),
            links: Arc::new(LinkSigner::random()),
            tickets: Arc::new(Tickets::default()),
            device_links: Arc::new(devices::Links::default()),
            calls: Arc::new(Calls::default()),
            group_calls: Arc::new(GroupCalls::default()),
            ice: Arc::new(IceConfig::default()),
        }
    }

    pub fn with_fcm(mut self, fcm: Option<Fcm>) -> Self {
        self.fcm = fcm.map(Arc::new);
        self
    }

    pub fn with_ice(mut self, ice: IceConfig) -> Self {
        self.ice = Arc::new(ice);
        self
    }
}
