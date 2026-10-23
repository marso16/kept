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
    let base = format!("http://{}:{}", args.host, args.port);
    let password = match std::env::var("MSG_PASSWORD") {
        Ok(password) => password,
        Err(_) => rpassword::prompt_password("password: ")?,
    };

    let creds = Credentials {
        username: args.user,
        password,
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
    let mut current: Option<String> = None;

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
                    Ok(ServerEvent::Message(m)) => print_message(&m, &api.username, current.as_deref()),
                    Ok(ServerEvent::Error { message }) => println!("error: {message}"),
                    Err(e) => println!("unrecognized server event: {e}"),
                }
            }
            line = lines.next_line() => {
                let Some(line) = line? else { break };
                if line.trim().is_empty() {
                    continue;
                }
                if !line.starts_with('/') {
                    let Some(peer) = &current else {
                        println!("no open conversation; use /chat <user>");
                        continue;
                    };
                    let event = ClientEvent::Send { to: peer.clone(), body: line };
                    ws_tx.send(tungstenite::Message::text(serde_json::to_string(&event)?)).await?;
                    continue;
                }

                let (command, arg) = line.split_once(' ').map_or((line.as_str(), ""), |(c, a)| (c, a.trim()));
                if matches!(command, "/quit" | "/exit") {
                    break;
                }
                if let Err(e) = commands::run(&api, &mut current, command, arg).await {
                    println!("error: {e:#}");
                }
            }
        }
    }

    api.logout().await;
    Ok(())
}
