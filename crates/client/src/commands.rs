use anyhow::{Context, bail};
use proto::Conversation;

use crate::api::Api;
use crate::display::{HELP, format_time, print_message};

pub async fn run(
    api: &Api,
    current: &mut Option<String>,
    command: &str,
    arg: &str,
) -> anyhow::Result<()> {
    let me = api.username.as_str();
    match command {
        "/help" => println!("{HELP}"),
        "/users" => {
            let users: Vec<String> = api.get("/api/users").await?;
            println!("users: {}", users.join(", "));
        }
        "/convos" => {
            let convos: Vec<Conversation> = api.get("/api/conversations").await?;
            if convos.is_empty() {
                println!("no conversations yet");
            }
            for c in convos {
                let m = &c.last_message;
                println!(
                    "{:<16} [{}] {}: {}",
                    c.peer,
                    format_time(m.sent_at),
                    m.from,
                    m.body
                );
            }
        }
        "/chat" if !arg.is_empty() => {
            let history = api.history(arg, 20).await?;
            *current = Some(arg.to_owned());
            println!("--- conversation with {arg} ---");
            for m in &history {
                print_message(m, me, current.as_deref());
            }
        }
        "/history" => {
            let Some(peer) = current.as_deref() else {
                bail!("no open conversation; use /chat <user>")
            };
            let limit = if arg.is_empty() {
                50
            } else {
                arg.parse().context("usage: /history [n]")?
            };
            for m in &api.history(peer, limit).await? {
                print_message(m, me, Some(peer));
            }
        }
        _ => println!("unknown command; type /help"),
    }
    Ok(())
}
