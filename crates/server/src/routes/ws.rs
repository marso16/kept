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
use crate::db::User;
use crate::error::AppError;
use crate::presence;
use crate::{calls, chat, groupcalls};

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
    // Opened from a call notification: ring here too.
    for event in calls::ringing_for(&state, user.id) {
        let _ = tx.send(event);
    }
    for event in groupcalls::current_for(&state, user.id).await {
        let _ = tx.send(event);
    }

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
                client_key,
                mentions,
            }) => chat::deliver(
                &state,
                &user,
                conversation_id,
                chat::Outgoing {
                    body: &body,
                    reply_to,
                    attachments: &attachments,
                    client_key: client_key.as_deref(),
                    mentions: &mentions,
                    any_epoch: false,
                },
            )
            .await
            .err(),
            Ok(ClientEvent::Typing { conversation_id }) => {
                chat::typing(&state, &user, conversation_id).await.err()
            }
            Ok(ClientEvent::CallStart {
                call_id,
                conversation_id,
                sdp,
                video,
            }) => calls::start(&state, &user, &call_id, conversation_id, &sdp, video)
                .await
                .err(),
            Ok(ClientEvent::GroupCallJoin {
                conversation_id,
                device,
            }) => groupcalls::join(&state, &user, conn_id, conversation_id, &device)
                .await
                .err(),
            Ok(ClientEvent::GroupCallLeave {
                conversation_id,
                device,
            }) => {
                groupcalls::leave(&state, &user, conversation_id, &device).await;
                None
            }
            Ok(ClientEvent::GroupCallSignal {
                conversation_id,
                device,
                to,
                to_device,
                signal,
            }) => groupcalls::signal(
                &state,
                &user,
                conversation_id,
                &device,
                &to,
                &to_device,
                &signal,
            )
            .err(),
            Ok(ClientEvent::CallRingingAck { call_id }) => {
                calls::ringing(&state, &user, &call_id).err()
            }
            Ok(ClientEvent::CallAnswer { call_id, sdp }) => {
                calls::answer(&state, &user, &call_id, &sdp).err()
            }
            Ok(ClientEvent::CallIce { call_id, candidate }) => {
                calls::ice(&state, &user, &call_id, &candidate).err()
            }
            Ok(ClientEvent::CallEnd { call_id }) => {
                calls::end(&state, &user, &call_id);
                None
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
    groupcalls::connection_closed(&state, user.id, conn_id);
    if last {
        if let Err(e) = presence::went_offline(&state, &user).await {
            tracing::warn!("announcing presence: {e}");
        }
        calls::went_offline(&state, user.id);
    }
    writer.abort();
    tracing::info!(username = %user.username, conn_id, "disconnected");
}

/// A single-use ticket for opening the live connection from a browser.
pub async fn ticket(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<axum::Json<proto::WsTicket>, AppError> {
    // Connecting counts as using the device (for the Devices list).
    state.db.touch_session(&auth.token_hash).await?;
    Ok(axum::Json(proto::WsTicket {
        ticket: state.tickets.issue(&auth.token_hash),
    }))
}

/// STUN/TURN servers for connecting a call.
pub async fn ice_servers(
    State(state): State<AppState>,
    auth: AuthUser,
) -> axum::Json<proto::IceServers> {
    axum::Json(proto::IceServers {
        ice_servers: state.ice.servers_for(&auth.user),
    })
}

#[derive(serde::Deserialize)]
pub struct DeclineFromPhone {
    call_id: String,
    secret: String,
}

/// The Android app's ringing screen declining, with the secret from its
/// encrypted call notification instead of a session.
pub async fn decline_from_phone(
    State(state): State<AppState>,
    axum::Json(req): axum::Json<DeclineFromPhone>,
) -> Result<axum::http::StatusCode, AppError> {
    calls::decline_with_secret(&state, &req.call_id, &req.secret)?;
    Ok(axum::http::StatusCode::NO_CONTENT)
}

/// The phone's ringing screen says it rings (secret instead of a session).
pub async fn ringing_from_phone(
    State(state): State<AppState>,
    axum::Json(req): axum::Json<DeclineFromPhone>,
) -> Result<axum::http::StatusCode, AppError> {
    calls::ringing_with_secret(&state, &req.call_id, &req.secret)?;
    Ok(axum::http::StatusCode::NO_CONTENT)
}
