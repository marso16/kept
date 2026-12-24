mod api;
mod commands;
mod display;

use anyhow::Context;
use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use proto::{ClientEvent, Credentials, ServerEvent};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest};

use api::Api;
use display::print_message;

#[derive(Parser)]
struct Args {
    #[arg(long, env = "HOST")]
    host: String,

    #[arg(long, env = "PORT")]
    port: u16,

    #[arg(short, long)]
    user: String,

    #[arg(long)]
    register: bool,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    let args = Args::parse();
    // The server itself only listens locally; a public host is reached through
    // nginx over HTTPS on the standard port.
    let local = matches!(args.host.as_str(), "127.0.0.1" | "localhost" | "::1");
    let base = if local {
        format!("http://{}:{}", args.host, args.port)
    } else {
        format!("https://{}", args.host)
    };
    let password = match std::env::var("MSG_PASSWORD") {
        Ok(password) => password,
        Err(_) => rpassword::prompt_password("password: ")?,
    };

    // The terminal client does not do end-to-end encryption, so the server
    // no longer accepts its messages; it is kept for reading what it can.
    let creds = Credentials {
        username: args.user,
        password,
        keys: None,
    };
    let action = if args.register { "register" } else { "login" };
    let api = Api::sign_in(&base, &creds, args.register)
        .await
        .with_context(|| format!("{action} at {base} failed"))?;

    let mut request = api.ws_url().into_client_request()?;
    request
        .headers_mut()
        .insert("authorization", format!("Bearer {}", api.token).parse()?);
    let (ws, _) = tokio_tungstenite::connect_async(request)
        .await
        .context("opening WebSocket")?;
    let (mut ws_tx, mut ws_rx) = ws.split();

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut chats = commands::Chats::default();
    // Know conversation names up front so incoming messages can say where they are from.
    if let Err(e) = chats.refresh(&api).await {
        println!("could not load conversations: {e:#}");
    }

    loop {
        tokio::select! {
            frame = ws_rx.next() => {
                let text = match frame {
                    Some(Ok(tungstenite::Message::Text(text))) => text,
                    Some(Ok(tungstenite::Message::Close(_))) | None => {
                        println!("disconnected from server");
                        break;
                    }
                    Some(Ok(_)) => continue,
                    Some(Err(e)) => {
                        println!("connection error: {e}");
                        break;
                    }
                };
                match serde_json::from_str::<ServerEvent>(&text) {
                    Ok(ServerEvent::Ready { username }) => {
                        println!("connected as {username}. type /help for commands.");
                    }
                    Ok(ServerEvent::Message(m)) => {
                        if !chats.titles.contains_key(&m.conversation_id) {
                            let _ = chats.refresh(&api).await;
                        }
                        print_message(&m, &api.username, &chats);
                    }
                    Ok(ServerEvent::Error { message }) => println!("error: {message}"),
                    Ok(ServerEvent::ContactRequest { from, note }) => {
                        if let Some(note) = note {
                            println!("{from} says: {note}");
                        }
                        println!("contact request from {from}: /accept {from} or /decline {from}");
                    }
                    Ok(ServerEvent::ConversationChanged { .. }) => {
                        let _ = chats.refresh(&api).await;
                    }
                    Ok(ServerEvent::ConversationRemoved { id }) => {
                        println!("you are no longer in {}", chats.title(id));
                        if chats.current == Some(id) {
                            chats.current = None;
                        }
                    }
                    Ok(ServerEvent::ContactAccepted { username }) => {
                        println!("you and {username} are now contacts; /chat {username}");
                    }
                    Ok(ServerEvent::MessageUpdated(m)) => {
                        print!("updated: ");
                        print_message(&m, &api.username, &chats);
                    }
                    Ok(ServerEvent::SignedOut) => {
                        println!("this session was signed out from another device");
                        return Ok(());
                    }
                    Ok(ServerEvent::CallIncoming { from, .. }) => {
                        println!("{from} is calling you; answer in the web app");
                    }
                    // Typing, read receipts, presence and calls are for the web app.
                    Ok(
                        ServerEvent::ContactsChanged
                        | ServerEvent::Typing { .. }
                        | ServerEvent::Read { .. }
                        | ServerEvent::Presence { .. }
                        | ServerEvent::MessagesFaded { .. }
                        | ServerEvent::CallRinging { .. }
                        | ServerEvent::CallAccepted { .. }
                        | ServerEvent::CallIce { .. }
                        | ServerEvent::CallEnded { .. }
                        | ServerEvent::GroupCallSignal { .. }
                        | ServerEvent::ScheduledChanged { .. },
                    ) => {}
                    Ok(ServerEvent::GroupCall {
                        conversation_id,
                        participants,
                        ..
                    }) => {
                        if participants.is_empty() {
                            println!("the call in {} ended", chats.title(conversation_id));
                        } else {
                            println!(
                                "a call is going on in {}; join in the web app",
                                chats.title(conversation_id)
                            );
                        }
                    }
                    Err(e) => println!("unrecognized server event: {e}"),
                }
            }
            line = lines.next_line() => {
                let Some(line) = line? else { break };
                if line.trim().is_empty() {
                    continue;
                }
                if !line.starts_with('/') {
                    let Some(conversation_id) = chats.current else {
                        println!("no open conversation; use /chat <user> or /open <id>");
                        continue;
                    };
                    let event = ClientEvent::Send { conversation_id, body: line, reply_to: None, attachments: Vec::new(), client_key: None, mentions: Vec::new() };
                    ws_tx.send(tungstenite::Message::text(serde_json::to_string(&event)?)).await?;
                    continue;
                }

                let (command, arg) = line.split_once(' ').map_or((line.as_str(), ""), |(c, a)| (c, a.trim()));
                if matches!(command, "/quit" | "/exit") {
                    break;
                }
                if let Err(e) = commands::run(&api, &mut chats, command, arg).await {
                    println!("error: {e:#}");
                }
            }
        }
    }

    api.logout().await;
    Ok(())
}
