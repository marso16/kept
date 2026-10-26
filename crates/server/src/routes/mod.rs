mod accounts;
mod attachments;
mod avatars;
mod contacts;
mod devices;
mod invites;
mod keys;
mod me;
mod messages;
mod push;
mod reports;
mod search;
mod ws;

use std::time::Duration;

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE};
use axum::http::{HeaderValue, Method};
use axum::routing::{delete, get, patch, post, put};
use proto::{MAX_ATTACHMENT_BYTES, MAX_AVATAR_UPLOAD_BYTES};

use tower_http::cors::CorsLayer;

use crate::{AppState, web};

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/api/register", post(accounts::register))
        .route("/api/login", post(accounts::login))
        .route("/api/logout", post(accounts::logout))
        .route("/api/recover", post(accounts::recover))
        .route("/api/recover/key", post(accounts::recover_key))
        .route("/api/prelogin/{username}", get(accounts::prelogin))
        .route(
            "/api/me/key",
            get(accounts::my_key).post(accounts::setup_keys),
        )
        .route(
            "/api/conversations/{id}/keys",
            get(keys::get).post(keys::add),
        )
        .route("/api/conversations/{id}/member-keys", get(keys::members))
        .route(
            "/api/me/recovery-codes",
            get(accounts::recovery_status).post(accounts::new_recovery_codes),
        )
        .route("/api/me", get(me::get).delete(me::delete_account))
        .route("/api/me/password", post(me::change_password))
        .route("/api/me/sessions", get(me::sessions))
        .route("/api/me/devices", get(devices::list))
        .route("/api/me/devices/{id}", delete(devices::sign_out))
        .route("/api/link/start", post(devices::start))
        .route("/api/link/poll", post(devices::poll))
        .route("/api/link/{code}", get(devices::peek))
        .route("/api/link/{code}/approve", post(devices::approve))
        .route("/api/link/{code}/decline", post(devices::decline))
        .route(
            "/api/me/sessions/sign-out-others",
            post(me::sign_out_others),
        )
        .route("/api/me/export", get(me::export))
        .route("/api/me/handle", post(me::new_handle))
        .route("/api/me/invite", post(me::new_invite))
        .route(
            "/api/me/invites",
            get(invites::list_mine).post(invites::create),
        )
        .route("/api/me/invites/{code}", delete(invites::revoke))
        .route(
            "/api/me/avatar",
            put(avatars::set_mine)
                .layer(DefaultBodyLimit::max(MAX_AVATAR_UPLOAD_BYTES + 1024))
                .delete(avatars::remove_mine),
        )
        .route("/api/me/about", put(avatars::set_about))
        .route(
            "/api/conversations/{id}/description",
            put(avatars::set_description),
        )
        .route("/api/avatars/users/{username}", get(avatars::user))
        .route("/api/avatars/groups/{id}", get(avatars::group))
        .route(
            "/api/conversations/{id}/avatar",
            put(avatars::set_group)
                .layer(DefaultBodyLimit::max(MAX_AVATAR_UPLOAD_BYTES + 1024))
                .delete(avatars::remove_group),
        )
        .route("/api/me/presence", put(me::set_presence))
        .route("/api/me/receipts", put(me::receipts))
        .route("/api/me/calm", get(me::calm))
        .route("/api/me/calm/quiet-hours", put(me::quiet_hours))
        .route("/api/me/calm/pause", post(me::pause))
        .route("/api/me/calm/digest", put(me::digest))
        .route("/api/me/calm/mentions", put(me::mentions))
        .route(
            "/api/me/calm/break-through/{username}",
            put(me::add_break_through).delete(me::remove_break_through),
        )
        .route("/api/contacts", get(contacts::list))
        .route("/api/contacts/requests", post(contacts::request))
        .route("/api/contacts/{username}", delete(contacts::remove))
        .route("/api/contacts/{username}/accept", post(contacts::accept))
        .route("/api/contacts/{username}/decline", post(contacts::decline))
        .route(
            "/api/contacts/{username}/boundaries",
            put(contacts::boundaries),
        )
        .route(
            "/api/contacts/{username}/block",
            put(contacts::block).delete(contacts::unblock),
        )
        .route(
            "/api/invites/{code}",
            get(invites::preview).post(invites::accept),
        )
        .route("/api/conversations", get(messages::list))
        .route("/api/conversations/direct", post(messages::open_direct))
        .route("/api/groups", post(messages::create_group))
        .route(
            "/api/conversations/{id}",
            get(messages::get).patch(messages::rename),
        )
        .route(
            "/api/conversations/{id}/members",
            post(messages::add_member),
        )
        .route(
            "/api/conversations/{id}/members/{username}",
            delete(messages::remove_member),
        )
        .route(
            "/api/conversations/{id}/messages",
            get(messages::history).post(messages::send),
        )
        .route("/api/conversations/{id}/read", post(messages::read))
        .route("/api/conversations/{id}/fade", put(messages::set_fade))
        .route("/api/conversations/{id}/color", put(messages::set_color))
        .route("/api/conversations/{id}/kept", get(messages::kept))
        .route("/api/conversations/{id}/media", get(messages::media))
        .route("/api/conversations/{id}/polls", post(messages::create_poll))
        .route(
            "/api/conversations/{id}/location",
            post(messages::share_location),
        )
        .route(
            "/api/message/{id}/location",
            put(messages::move_location).delete(messages::stop_location),
        )
        .route("/api/tiles/{z}/{x}/{y}", get(messages::tile))
        .route(
            "/api/conversations/{id}/scheduled",
            get(messages::scheduled).post(messages::schedule),
        )
        .route(
            "/api/scheduled/{id}",
            put(messages::reschedule).delete(messages::cancel_scheduled),
        )
        .route(
            "/api/scheduled/{id}/send",
            post(messages::send_scheduled_now),
        )
        .route("/api/polls/{id}/vote", put(messages::vote))
        .route("/api/polls/{id}/close", post(messages::close_poll))
        .route("/api/polls/{id}/items", post(messages::add_item))
        .route(
            "/api/poll-items/{id}",
            put(messages::set_done).delete(messages::remove_item),
        )
        .route(
            "/api/conversations/{id}/attachments",
            // Room for the largest file plus request overhead.
            post(attachments::upload)
                .layer(DefaultBodyLimit::max(MAX_ATTACHMENT_BYTES + 64 * 1024)),
        )
        .route("/api/attachments/{id}", get(attachments::download))
        .route("/api/attachments/{id}/thumb", get(attachments::thumb))
        .route("/api/attachments/{id}/link", get(attachments::link))
        .route("/files/{id}", get(attachments::open))
        .route(
            "/api/message/{id}",
            patch(messages::edit).delete(messages::delete),
        )
        .route("/api/push", get(push::info))
        .route(
            "/api/push/subscription",
            put(push::subscribe).delete(push::unsubscribe),
        )
        .route(
            "/api/push/app",
            put(push::subscribe_app).delete(push::unsubscribe_app),
        )
        .route(
            "/api/message/{id}/pin",
            put(messages::pin).delete(messages::unpin),
        )
        .route(
            "/api/message/{id}/keep",
            put(messages::keep).delete(messages::unkeep),
        )
        .route(
            "/api/message/{id}/reaction",
            put(messages::react).delete(messages::unreact),
        )
        .route("/api/search", get(search::search))
        .route("/api/reports", post(reports::create))
        .route("/api/admin/reports", get(reports::list))
        .route("/api/admin/reports/{id}/resolve", post(reports::resolve))
        .route(
            "/api/admin/users/{username}/unsuspend",
            post(reports::unsuspend),
        )
        .route("/api/ws-ticket", post(ws::ticket))
        .route("/api/health", get(health))
        .route("/api/calls/ice", get(ws::ice_servers))
        .route("/api/calls/decline", post(ws::decline_from_phone))
        .route("/api/calls/ringing", post(ws::ringing_from_phone))
        .route("/ws", get(ws::handler))
        .route("/download/{name}", get(web::download))
        .fallback(web::serve)
        .layer(app_origins())
        .with_state(state)
}

/// The Android app runs the web app from its own origin and signs in with a
/// token (no cookies), so its requests to this server are allowed. No other
/// site is.
fn app_origins() -> CorsLayer {
    CorsLayer::new()
        .allow_origin([
            HeaderValue::from_static("https://localhost"),
            HeaderValue::from_static("capacitor://localhost"),
        ])
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
        ])
        .allow_headers([AUTHORIZATION, CONTENT_TYPE])
        .expose_headers([CONTENT_TYPE, axum::http::header::CONTENT_LENGTH])
        .max_age(Duration::from_secs(3600))
}

/// For uptime checks: 200 when the server and its database answer.
async fn health(
    axum::extract::State(state): axum::extract::State<AppState>,
) -> axum::http::StatusCode {
    if state.db.ping().await {
        axum::http::StatusCode::OK
    } else {
        axum::http::StatusCode::SERVICE_UNAVAILABLE
    }
}
