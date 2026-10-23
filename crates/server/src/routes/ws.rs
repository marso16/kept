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
use crate::chat::deliver;
use crate::db::User;
use crate::error::AppError;

#[derive(Deserialize)]
struct WsQuery {
    token: Option<String>,
}

/// Like [`AuthUser`], but also accepts `?token=`, since browsers cannot set
/// headers on a WebSocket handshake.
pub struct WsUser(User);

impl FromRequestParts<AppState> for WsUser {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let query = Query::<WsQuery>::try_from_uri(&parts.uri)
            .ok()
            .and_then(|q| q.0.token);
        let token = bearer_token(parts)
            .or(query.as_deref())
            .ok_or(AppError::Unauthorized)?;
        Ok(WsUser(AuthUser::from_token(state, token).await?.user))
    }
}

pub async fn handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    WsUser(user): WsUser,
) -> Response {
    ws.on_upgrade(move |socket| handle_socket(socket, state, user))
}

async fn handle_socket(socket: WebSocket, state: AppState, user: User) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<ServerEvent>();
    let conn_id = state.hub.register(user.id, tx.clone());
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
            Ok(ClientEvent::Send { to, body }) => deliver(&state, &user, &to, &body).await.err(),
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

    state.hub.unregister(user.id, conn_id);
    writer.abort();
    tracing::info!(username = %user.username, conn_id, "disconnected");
}
