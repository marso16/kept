pub mod auth;
pub mod chat;
pub mod db;
pub mod error;
pub mod hub;
mod routes;
mod web;

use std::sync::Arc;

use db::Db;
use hub::Hub;

pub use routes::router;

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Db>,
    pub hub: Arc<Hub>,
}

impl AppState {
    pub fn new(db: Db) -> Self {
        Self {
            db: Arc::new(db),
            hub: Arc::new(Hub::default()),
        }
    }
}
