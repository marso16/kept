use chrono::{Local, TimeZone};
use proto::Message;

use crate::commands::Chats;

pub const HELP: &str = "\
commands:
  /me                 show your handle and invite link
  /add <handle|link> [note]
                      send a contact request (handle looks like name.1234), with an
                      optional short note, or use an invite link
  /invite [once] [1h|24h|7d|30d]
                      make an extra invite link for one person and/or for a while
  /contacts           list contacts, requests and blocked people
  /accept <user>      accept a contact request
  /decline <user>     decline a contact request (they are not told)
  /remove <user>      remove a contact or cancel your request
  /block <user>       block someone (they are not told)
  /unblock <user>     unblock someone
  /chat <user>        open your direct chat with a contact
  /convos             list your conversations, with their numbers
  /open <number>      open a conversation from /convos (groups included)
  /group <name> <user,user,...>
                      create a group with some of your contacts
  /attach <path> [caption]
                      send a file to the open conversation
  /history [n]        show the last n messages of the open conversation (default 50)
  /fade <off|1h|1d|7d|30d>
                      let new messages in the open conversation fade after that long
  /help               show this help
  /quit               exit
anything else is sent to the open conversation";

pub fn format_time(millis: i64) -> String {
    Local
        .timestamp_millis_opt(millis)
        .single()
        .map(|t| t.format("%H:%M").to_string())
        .unwrap_or_default()
}

/// Short form inside the open conversation; otherwise says which one it is in.
pub fn print_message(m: &Message, me: &str, chats: &Chats) {
    let time = format_time(m.sent_at);
    if let Some(quoted) = &m.reply_to {
        let text = if quoted.deleted {
            "[deleted]"
        } else {
            quoted.body.as_str()
        };
        println!(
            "        > {}: {}",
            quoted.from,
            text.lines().next().unwrap_or("")
        );
    }
    let body = if m.deleted {
        "[deleted]"
    } else {
        m.body.as_str()
    };
    let edited = match (m.edited_at.is_some() && !m.deleted, m.kept) {
        (true, true) => " (edited, kept)",
        (true, false) => " (edited)",
        (false, true) => " (kept)",
        (false, false) => "",
    };
    let who = if m.from == me { "you" } else { m.from.as_str() };
    if chats.current == Some(m.conversation_id) {
        println!("[{time}] {who}: {body}{edited}");
    } else {
        println!(
            "[{time}] {} | {who}: {body}{edited}   (/open {} to reply)",
            chats.title(m.conversation_id),
            m.conversation_id
        );
    }
    for file in &m.attachments {
        match &file.voice {
            Some(voice) => {
                let seconds = (voice.duration_ms + 500) / 1000;
                println!(
                    "        [voice message {}:{:02}; play it in the web app]",
                    seconds / 60,
                    seconds % 60
                );
            }
            None => println!("        [file: {}, {}]", file.name, human_size(file.size)),
        }
    }
    if !m.reactions.is_empty() {
        let line: Vec<String> = m
            .reactions
            .iter()
            .map(|r| format!("{} {}", r.emoji, r.users.len()))
            .collect();
        println!("        [{}]", line.join("  "));
    }
}

pub fn human_size(bytes: i64) -> String {
    match bytes {
        b if b >= 1024 * 1024 => format!("{:.1} MB", b as f64 / (1024.0 * 1024.0)),
        b if b >= 1024 => format!("{} KB", b / 1024),
        b => format!("{b} bytes"),
    }
}
