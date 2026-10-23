mod accounts;
mod messages;
mod users;
mod ws;

use axum::Router;
use axum::routing::{get, post};

use crate::{AppState, web};

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/api/register", post(accounts::register))
        .route("/api/login", post(accounts::login))
        .route("/api/logout", post(accounts::logout))
        .route("/api/users", get(users::list))
        .route("/api/conversations", get(messages::conversations))
        .route(
            "/api/messages/{peer}",
            get(messages::history).post(messages::send),
        )
        .route("/ws", get(ws::handler))
        .fallback(web::serve)
        .with_state(state)
}
