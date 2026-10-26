use std::collections::HashMap;

use anyhow::{Context, bail};
use proto::{
    ContactEntry, ContactList, ContactRequestBody, Conversation, ConversationKind, CreateGroup,
    InviteLink, NewInvite, OpenDirect, Profile, RequestOutcome, RequestResult, SendRequest,
    SetFade,
};
use reqwest::Method;

use crate::api::Api;
use crate::display::{HELP, format_time, print_message};

/// The open conversation and the names of the ones we know about.
#[derive(Default)]
pub struct Chats {
    pub current: Option<i64>,
    pub titles: HashMap<i64, String>,
}

impl Chats {
    pub fn title(&self, id: i64) -> String {
        self.titles
            .get(&id)
            .cloned()
            .unwrap_or_else(|| format!("chat {id}"))
    }

    fn remember(&mut self, c: &Conversation, me: &str) -> String {
        let title = match c.kind {
            ConversationKind::Group => c.title.clone().unwrap_or_else(|| "group".into()),
            ConversationKind::Direct => c
                .members
                .iter()
                .find(|m| m.username != me)
                .map_or_else(|| me.to_owned(), |m| m.username.clone()),
        };
        self.titles.insert(c.id, title.clone());
        title
    }

    pub async fn refresh(&mut self, api: &Api) -> anyhow::Result<Vec<Conversation>> {
        let list: Vec<Conversation> = api.get("/api/conversations").await?;
        for c in &list {
            self.remember(c, &api.username);
        }
        Ok(list)
    }

    /// Makes `c` the open conversation and prints its recent history.
    async fn open(&mut self, api: &Api, c: &Conversation) -> anyhow::Result<()> {
        let title = self.remember(c, &api.username);
        self.current = Some(c.id);
        println!("--- {title} ---");
        for m in &api.history(c.id, 20).await? {
            print_message(m, &api.username, self);
        }
        Ok(())
    }
}

pub async fn run(api: &Api, chats: &mut Chats, command: &str, arg: &str) -> anyhow::Result<()> {
    match command {
        "/help" => println!("{HELP}"),
        "/me" => {
            let me: Profile = api.get("/api/me").await?;
            println!("handle:      {}", me.handle);
            println!("invite link: {}/add/{}", api.base, me.invite_code);
        }
        "/invite" => {
            let mut options = NewInvite {
                max_uses: None,
                expires_in_hours: None,
            };
            for word in arg.split_whitespace() {
                match word {
                    "once" => options.max_uses = Some(1),
                    "1h" => options.expires_in_hours = Some(1),
                    "24h" => options.expires_in_hours = Some(24),
                    "7d" => options.expires_in_hours = Some(24 * 7),
                    "30d" => options.expires_in_hours = Some(24 * 30),
                    _ => bail!("usage: /invite [once] [1h|24h|7d|30d]"),
                }
            }
            let link: InviteLink = api.post("/api/me/invites", &options).await?;
            println!("invite link: {}/add/{}", api.base, link.code);
        }
        "/add" if !arg.is_empty() => {
            let (target, note) = arg
                .split_once(' ')
                .map_or((arg, None), |(t, n)| (t, Some(n.trim().to_owned())));
            let result: RequestResult = match target.split_once("/add/") {
                Some((_, code)) => {
                    api.post(&format!("/api/invites/{code}"), &serde_json::json!({}))
                        .await?
                }
                None => {
                    let body = ContactRequestBody {
                        handle: target.to_owned(),
                        note,
                    };
                    api.post("/api/contacts/requests", &body).await?
                }
            };
            match result.outcome {
                RequestOutcome::Accepted => {
                    println!("you and {0} are now contacts; /chat {0}", result.username)
                }
                RequestOutcome::Pending => println!("request sent to {}", result.username),
            }
        }
        "/contacts" => {
            let list: ContactList = api.get("/api/contacts").await?;
            let show = |title: &str, entries: &[ContactEntry]| {
                if !entries.is_empty() {
                    let names: Vec<_> = entries.iter().map(|e| e.username.as_str()).collect();
                    println!("{title}: {}", names.join(", "));
                }
            };
            show("contacts", &list.contacts);
            show("requests for you", &list.incoming);
            for entry in &list.incoming {
                if let Some(note) = &entry.note {
                    println!("  {} says: {note}", entry.username);
                }
            }
            show("waiting on", &list.outgoing);
            show("blocked", &list.blocked);
            if list.contacts.is_empty() && list.incoming.is_empty() && list.outgoing.is_empty() {
                println!("no contacts yet; share your handle from /me");
            }
        }
        "/accept" | "/decline" | "/remove" | "/block" | "/unblock" if !arg.is_empty() => {
            let (method, path) = match command {
                "/accept" => (Method::POST, format!("/api/contacts/{arg}/accept")),
                "/decline" => (Method::POST, format!("/api/contacts/{arg}/decline")),
                "/remove" => (Method::DELETE, format!("/api/contacts/{arg}")),
                "/block" => (Method::PUT, format!("/api/contacts/{arg}/block")),
                _ => (Method::DELETE, format!("/api/contacts/{arg}/block")),
            };
            api.send_empty(method, &path).await?;
            println!("done");
        }
        "/convos" => {
            let convos = chats.refresh(api).await?;
            if convos.is_empty() {
                println!("no conversations yet");
            }
            for c in convos {
                let unread = if c.unread > 0 {
                    format!(" ({} unread)", c.unread)
                } else {
                    String::new()
                };
                let last = c.last_message.as_ref().map_or_else(
                    || "no messages yet".to_owned(),
                    |m| format!("[{}] {}: {}", format_time(m.sent_at), m.from, m.body),
                );
                println!("{:>4}  {:<20} {last}{unread}", c.id, chats.title(c.id));
            }
        }
        "/chat" if !arg.is_empty() => {
            let c: Conversation = api
                .post(
                    "/api/conversations/direct",
                    &OpenDirect {
                        username: arg.to_owned(),
                    },
                )
                .await?;
            chats.open(api, &c).await?;
        }
        "/open" if !arg.is_empty() => {
            let id: i64 = arg.parse().context("usage: /open <number from /convos>")?;
            let c: Conversation = api.get(&format!("/api/conversations/{id}")).await?;
            chats.open(api, &c).await?;
        }
        "/group" if !arg.is_empty() => {
            let Some((title, people)) = arg.rsplit_once(' ') else {
                bail!("usage: /group <name> <user,user,...>");
            };
            let request = CreateGroup {
                title: title.trim().to_owned(),
                members: people.split(',').map(|u| u.trim().to_owned()).collect(),
            };
            let c: Conversation = api.post("/api/groups", &request).await?;
            chats.open(api, &c).await?;
        }
        "/attach" if !arg.is_empty() => {
            let Some(id) = chats.current else {
                bail!("no open conversation; use /chat <user> or /open <number>")
            };
            let (path, caption) = arg.split_once(' ').unwrap_or((arg, ""));
            let bytes = tokio::fs::read(path)
                .await
                .with_context(|| format!("reading {path}"))?;
            let name = std::path::Path::new(path)
                .file_name()
                .map_or_else(|| "file".into(), |n| n.to_string_lossy().into_owned());
            let file = api.upload(id, &name, bytes).await?;
            let request = SendRequest {
                body: caption.trim().to_owned(),
                reply_to: None,
                attachments: vec![file.id],
                client_key: None,
                mentions: Vec::new(),
            };
            let _: proto::Message = api
                .post(&format!("/api/conversations/{id}/messages"), &request)
                .await?;
        }
        "/fade" if !arg.is_empty() => {
            let Some(id) = chats.current else {
                bail!("no open conversation; use /chat <user> or /open <number>")
            };
            let seconds = match arg {
                "off" => None,
                "1h" => Some(3600),
                "1d" => Some(86_400),
                "7d" => Some(7 * 86_400),
                "30d" => Some(30 * 86_400),
                _ => bail!("usage: /fade <off|1h|1d|7d|30d>"),
            };
            let _: Conversation = api
                .put(
                    &format!("/api/conversations/{id}/fade"),
                    &SetFade { seconds },
                )
                .await?;
            match seconds {
                Some(_) => println!("new messages here fade after {arg}"),
                None => println!("new messages here stay"),
            }
        }
        "/history" => {
            let Some(id) = chats.current else {
                bail!("no open conversation; use /chat <user> or /open <number>")
            };
            let limit = if arg.is_empty() {
                50
            } else {
                arg.parse().context("usage: /history [n]")?
            };
            for m in &api.history(id, limit).await? {
                print_message(m, &api.username, chats);
            }
        }
        _ => println!("unknown command; type /help"),
    }
    Ok(())
}
