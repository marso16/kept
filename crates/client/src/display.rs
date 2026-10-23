use chrono::{Local, TimeZone};
use proto::Message;

pub const HELP: &str = "\
commands:
  /chat <user>     open a conversation (shows recent history)
  /history [n]     show the last n messages of the open conversation (default 50)
  /convos          list your conversations
  /users           list all users
  /help            show this help
  /quit            exit
anything else is sent to the open conversation";

pub fn format_time(millis: i64) -> String {
    Local
        .timestamp_millis_opt(millis)
        .single()
        .map(|t| t.format("%H:%M").to_string())
        .unwrap_or_default()
}

pub fn print_message(m: &Message, me: &str, current: Option<&str>) {
    let peer = if m.from == me { &m.to } else { &m.from };
    let time = format_time(m.sent_at);
    if current == Some(peer.as_str()) {
        let who = if m.from == me { "you" } else { m.from.as_str() };
        println!("[{time}] {who}: {}", m.body);
    } else {
        println!(
            "[{time}] {} -> {}: {}   (/chat {peer} to reply)",
            m.from, m.to, m.body
        );
    }
}
