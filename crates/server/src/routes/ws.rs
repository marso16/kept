use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{FromRequestParts, Query, State};
use axum::http::request::Parts;
use axum::response::Response;
use futures_util::{SinkExt, StreamExt};
use proto::{ClientEvent, ServerEvent};
use serde::Deserialize;
use tokio::sync::mpsc;

use crate::AppState;
use crate::auth::{AuthUser, bearer_token};
use crate::chat;
use crate::db::User;
use crate::error::AppError;
use crate::presence;

#[derive(Deserialize)]
struct WsQuery {
    ticket: Option<String>,
}

/// The user and the session (device) they connected with. Signed in either
/// with an `Authorization` header (apps that can send one) or a single-use
/// `?ticket=` from `/api/ws-ticket` (browsers, which cannot). The session
/// token itself is never accepted in the URL, where it would be logged.
pub struct WsUser(User, String);

impl FromRequestParts<AppState> for WsUser {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        if let Some(token) = bearer_token(parts) {
            let auth = AuthUser::from_token(state, token).await?;
            return Ok(WsUser(auth.user, auth.token_hash));
        }
        let ticket = Query::<WsQuery>::try_from_uri(&parts.uri)
            .ok()
            .and_then(|q| q.0.ticket)
            .ok_or(AppError::Unauthorized)?;
        let session = state
            .tickets
            .redeem(&ticket)
            .ok_or(AppError::Unauthorized)?;
        let user = state
            .db
            .user_by_session(&session)
            .await?
            .ok_or(AppError::Unauthorized)?;
        Ok(WsUser(user, session))
    }
}

pub async fn handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    WsUser(user, session): WsUser,
) -> Response {
    ws.on_upgrade(move |socket| handle_socket(socket, state, user, session))
}

async fn handle_socket(socket: WebSocket, state: AppState, user: User, session: String) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<ServerEvent>();
    let (conn_id, first) = state.hub.register(user.id, &session, tx.clone());
    if first && let Err(e) = presence::came_online(&state, &user).await {
        tracing::warn!("announcing presence: {e}");
    }
    tracing::info!(username = %user.username, conn_id, "connected");
    let _ = tx.send(ServerEvent::Ready {
        username: user.username.clone(),
    });

    let writer = tokio::spawn(async move {
        while let Some(event) = rx.recv().await {
            let text = serde_json::to_string(&event).expect("ServerEvent serializes");
            if sink.send(WsMessage::Text(text.into())).await.is_err() {
                break;
            }
        }
    });

    while let Some(Ok(frame)) = stream.next().await {
        let text = match frame {
            WsMessage::Text(text) => text,
            WsMessage::Close(_) => break,
            _ => continue,
        };
        let reply = match serde_json::from_str::<ClientEvent>(&text) {
            Ok(ClientEvent::Send {
                conversation_id,
                body,
                reply_to,
                attachments,
            }) => chat::deliver(
                &state,
                &user,
                conversation_id,
                &body,
                reply_to,
                &attachments,
            )
            .await
            .err(),
            Ok(ClientEvent::Typing { conversation_id }) => {
                chat::typing(&state, &user, conversation_id).await.err()
            }
            Err(e) => Some(crate::error::AppError::BadRequest(format!(
                "invalid event: {e}"
            ))),
        };
        if let Some(err) = reply {
            let _ = tx.send(ServerEvent::Error {
                message: err.client_message(),
            });
        }
    }

    let last = state.hub.unregister(user.id, conn_id);
    if last && let Err(e) = presence::went_offline(&state, &user).await {
        tracing::warn!("announcing presence: {e}");
    }
    writer.abort();
    tracing::info!(username = %user.username, conn_id, "disconnected");
}

/// A single-use ticket for opening the live connection from a browser.
pub async fn ticket(State(state): State<AppState>, auth: AuthUser) -> axum::Json<proto::WsTicket> {
    axum::Json(proto::WsTicket {
        ticket: state.tickets.issue(&auth.token_hash),
    })
}
