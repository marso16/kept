use proto::{
    ConversationKind, EDIT_WINDOW_MS, MAX_ATTACHMENTS_PER_MESSAGE, MAX_BODY_CHARS, MAX_PINS,
    Message, PollKind, ServerEvent,
};

use crate::AppState;
use crate::attachments::delete_files;
use crate::calm::Ping;
use crate::conversations::{announce, membership};
use crate::db::{MessageMeta, User, now_millis};
use crate::error::AppError;
use crate::push::{self, Notification};

/// A message needs text, unless it carries files.
pub(crate) fn check_body(body: &str, has_files: bool) -> Result<(), AppError> {
    if body.trim().is_empty() && !has_files {
        return Err(AppError::BadRequest("message is empty".into()));
    }
    // Sealed text is checked for size on the device; here only its envelope.
    if body.starts_with(proto::SEALED_PREFIX) {
        if body.len() > proto::MAX_SEALED_CHARS {
            return Err(AppError::BadRequest("message is too long".into()));
        }
        return Ok(());
    }
    if body.chars().count() > MAX_BODY_CHARS {
        return Err(AppError::BadRequest(format!(
            "message exceeds {MAX_BODY_CHARS} characters"
        )));
    }
    Ok(())
}

/// You may write in a conversation you belong to; in a direct chat the other
/// person must also still be your contact (so blocking and removing work).
pub(crate) async fn can_write(
    state: &AppState,
    me: &User,
    conversation_id: i64,
) -> Result<Vec<i64>, AppError> {
    let membership = membership(state, me, conversation_id).await?;
    let members = state.db.member_ids(conversation_id).await?;
    if membership.kind == ConversationKind::Direct {
        let other = members.iter().copied().find(|&id| id != me.id);
        let ok = match other {
            Some(other) => state.db.are_contacts(me.id, other).await?,
            None => false,
        };
        if !ok {
            return Err(AppError::Forbidden(
                "you can only message your contacts".into(),
            ));
        }
    }
    Ok(members)
}

/// Members named with @username in `body` (any case), or everyone with
/// @everyone; never the writer.
pub fn mentioned(body: &str, members: &[(i64, String)], writer: i64) -> Vec<i64> {
    let mut found = Vec::new();
    let mut prev: Option<char> = None;
    for (i, c) in body.char_indices() {
        let starts_word = prev.is_none_or(|p| !(p.is_alphanumeric() || p == '_'));
        prev = Some(c);
        if c != '@' || !starts_word {
            continue;
        }
        let rest = &body[i + 1..];
        let len = rest
            .find(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_'))
            .unwrap_or(rest.len());
        let name = &rest[..len];
        if name.eq_ignore_ascii_case("everyone") {
            found.extend(members.iter().map(|(id, _)| *id));
        } else if let Some((id, _)) = members.iter().find(|(_, n)| n.eq_ignore_ascii_case(name)) {
            found.push(*id);
        }
    }
    found.retain(|&id| id != writer);
    found.sort_unstable();
    found.dedup();
    found
}

/// Records who a group message mentions; direct chats have no mentions.
/// The device names them (`names`, without "@"), since the text is sealed.
async fn record_mentions(
    state: &AppState,
    writer: i64,
    message: &Message,
    names: &[String],
) -> Result<Vec<i64>, AppError> {
    if !state.db.is_group(message.conversation_id).await? {
        return Ok(Vec::new());
    }
    let members = state.db.member_names(message.conversation_id).await?;
    let named: Vec<String> = names.iter().take(64).map(|n| format!("@{n}")).collect();
    let ids = mentioned(&named.join(" "), &members, writer);
    state.db.set_mentions(message.id, &ids).await?;
    Ok(ids)
}

pub(crate) fn send_all(state: &AppState, members: &[i64], event: &ServerEvent) {
    for &member in members {
        state.hub.send(member, event);
    }
}

/// A message as a device sends it.
#[derive(Default)]
pub struct Outgoing<'a> {
    /// Sealed on the device (see `crate::e2e`).
    pub body: &'a str,
    pub reply_to: Option<i64>,
    pub attachments: &'a [i64],
    /// Makes sending again safe (see `deliver`).
    pub client_key: Option<&'a str>,
    /// Who a group message mentions; the server cannot read the text.
    pub mentions: &'a [String],
    /// Scheduled messages were sealed when written; the chat's key may have
    /// changed since.
    pub any_epoch: bool,
}

/// Longest key a device may send with a message.
const MAX_CLIENT_KEY: usize = 64;

/// Sends a message; with a `client_key`, sending it again (after a lost
/// connection) returns the message already stored instead of a copy. That
/// copy goes back to the sender's devices only.
pub async fn deliver(
    state: &AppState,
    sender: &User,
    conversation_id: i64,
    out: Outgoing<'_>,
) -> Result<Message, AppError> {
    let client_key = out.client_key.filter(|k| !k.is_empty());
    if client_key.is_some_and(|k| k.len() > MAX_CLIENT_KEY) {
        return Err(AppError::BadRequest("client_key is too long".into()));
    }
    if let Some(key) = client_key
        && let Some(mut sent) = state.db.message_by_client_key(sender.id, key).await?
    {
        sent.client_key = Some(key.to_owned());
        state
            .hub
            .send(sender.id, &ServerEvent::Message(sent.clone()));
        return Ok(sent);
    }
    let mut attachments = out.attachments.to_vec();
    attachments.sort_unstable();
    attachments.dedup();
    if attachments.len() > MAX_ATTACHMENTS_PER_MESSAGE {
        return Err(AppError::BadRequest(format!(
            "a message can carry at most {MAX_ATTACHMENTS_PER_MESSAGE} files"
        )));
    }
    check_body(out.body, !attachments.is_empty())?;
    let members = can_write(state, sender, conversation_id).await?;
    crate::e2e::check_sealed(state, conversation_id, out.body, out.any_epoch).await?;
    if let Some(id) = out.reply_to {
        let quoted = state.db.message_meta(id).await?;
        if !quoted.is_some_and(|q| q.conversation_id == conversation_id) {
            return Err(AppError::BadRequest(
                "you can only reply to a message in this conversation".into(),
            ));
        }
    }
    let inserted = state
        .db
        .insert_message_keyed(
            conversation_id,
            sender,
            out.body,
            out.reply_to,
            &attachments,
            client_key,
        )
        .await;
    let inserted = match (inserted, client_key) {
        // The same message, sent twice at once: the other send stored it.
        (Err(sqlx::Error::Database(e)), Some(key)) if e.is_unique_violation() => {
            state.db.message_by_client_key(sender.id, key).await?
        }
        (result, _) => result?,
    };
    let mut message = inserted.ok_or_else(|| {
        AppError::BadRequest("those files cannot be sent: upload them to this chat first".into())
    })?;
    message.client_key = client_key.map(str::to_owned);
    let mentions = record_mentions(state, sender.id, &message, out.mentions).await?;
    send_all(state, &members, &ServerEvent::Message(message.clone()));
    notify_members(state, sender, &members, &message, &mentions).await;
    Ok(message)
}

/// Push notification for everyone else in the conversation. People
/// mentioned are told so, and may hear it even while quiet.
pub(crate) async fn notify_members(
    state: &AppState,
    sender: &User,
    members: &[i64],
    message: &Message,
    mentions: &[i64],
) {
    let others: Vec<i64> = members
        .iter()
        .copied()
        .filter(|&id| id != sender.id)
        .collect();
    if others.is_empty() || state.push.is_none() {
        return;
    }
    // The text is sealed: devices that can open it (browsers) show it;
    // the rest say what kind of message it is.
    let sealed = message.body.starts_with(proto::SEALED_PREFIX);
    let text = match &message.poll {
        Some(poll) if poll.kind == PollKind::Poll => "Poll".to_owned(),
        Some(_) => "Shared list".to_owned(),
        None if message.location.is_some() => {
            if message
                .location
                .as_ref()
                .is_some_and(|l| l.live_until.is_some())
            {
                "📍 Sharing their live location".to_owned()
            } else {
                "📍 Shared a location".to_owned()
            }
        }
        None if !message.attachments.is_empty() => describe_files(message),
        None if sealed => "New message".to_owned(),
        None => push::preview(&message.body),
    };
    // Browsers open it themselves (sw.js); kept small to fit a notification.
    let sealed = (sealed
        && message.poll.is_none()
        && message.location.is_none()
        && message.body.len() <= 3000)
        .then(|| message.body.clone());
    // Groups show their name as the title; direct chats show the sender.
    let group = state
        .db
        .conversation_title(message.conversation_id)
        .await
        .ok()
        .flatten();
    let group_name = group.clone();
    let (title, body, mention_body) = match group {
        Some(title) => (
            title,
            format!("{}: {text}", sender.username),
            format!("{} mentioned you: {text}", sender.username),
        ),
        None => (sender.username.clone(), text.clone(), text),
    };
    // Quiet recipients get a summary later instead (unless the sender breaks through).
    let notify_now = crate::calm::filter_push(
        state,
        &others,
        sender.id,
        message.conversation_id,
        Ping::Message {
            mentioned: mentions,
        },
    )
    .await;
    let (named, rest): (Vec<i64>, Vec<i64>) =
        notify_now.into_iter().partition(|id| mentions.contains(id));
    let tag = format!("conv-{}", message.conversation_id);
    let url = format!("/?c={}", message.conversation_id);
    if !named.is_empty() {
        push::notify(
            state,
            named,
            Notification {
                title: title.clone(),
                body: mention_body,
                tag: tag.clone(),
                url: url.clone(),
                sealed: sealed.clone(),
                prefix: group_name
                    .is_some()
                    .then(|| format!("{} mentioned you: ", sender.username))
                    .or(Some(String::new())),
            },
        );
    }
    push::notify(
        state,
        rest,
        Notification {
            title,
            body,
            tag,
            url,
            prefix: sealed.as_ref().map(|_| {
                group_name
                    .as_ref()
                    .map_or_else(String::new, |_| format!("{}: ", sender.username))
            }),
            sealed,
        },
    );
}

fn describe_files(message: &Message) -> String {
    if let [file] = message.attachments.as_slice()
        && let Some(voice) = &file.voice
    {
        let seconds = (voice.duration_ms + 500) / 1000;
        return format!("Voice message {}:{:02}", seconds / 60, seconds % 60);
    }
    let count = message.attachments.len();
    let images = message.attachments.iter().filter(|a| a.has_thumb).count();
    match (count, images == count) {
        (1, true) => "Photo".into(),
        (n, true) => format!("{n} photos"),
        (1, false) => "File".into(),
        (n, false) => format!("{n} files"),
    }
}

/// Your own message, not yet deleted, in a conversation you are still in.
async fn own_message(state: &AppState, me: &User, id: i64) -> Result<MessageMeta, AppError> {
    let not_found = || AppError::NotFound("no such message of yours".into());
    let meta = state.db.message_meta(id).await?.ok_or_else(not_found)?;
    if meta.sender_id != me.id || meta.deleted {
        return Err(not_found());
    }
    membership(state, me, meta.conversation_id)
        .await
        .map_err(|_| not_found())?;
    Ok(meta)
}

pub(crate) async fn broadcast_update(
    state: &AppState,
    meta: &MessageMeta,
    id: i64,
) -> Result<Message, AppError> {
    let message = state
        .db
        .message(id)
        .await?
        .ok_or_else(|| AppError::NotFound("no such message".into()))?;
    let members = state.db.member_ids(meta.conversation_id).await?;
    send_all(
        state,
        &members,
        &ServerEvent::MessageUpdated(message.clone()),
    );
    Ok(message)
}

pub async fn edit(
    state: &AppState,
    me: &User,
    id: i64,
    body: &str,
    mentions: &[String],
) -> Result<Message, AppError> {
    let meta = own_message(state, me, id).await?;
    let current = state.db.message(id).await?;
    if current.as_ref().is_some_and(|m| m.poll.is_some()) {
        return Err(AppError::Forbidden(
            "polls and lists cannot be edited".into(),
        ));
    }
    // Clearing the text is fine only if the message still has files.
    let has_files = current.is_some_and(|m| !m.attachments.is_empty());
    check_body(body, has_files)?;
    if now_millis() - meta.sent_at > EDIT_WINDOW_MS {
        return Err(AppError::Forbidden(
            "messages can only be edited for 15 minutes".into(),
        ));
    }
    can_write(state, me, meta.conversation_id).await?;
    crate::e2e::check_sealed(state, meta.conversation_id, body, false).await?;
    state.db.edit_message(id, body).await?;
    let message = broadcast_update(state, &meta, id).await?;
    // Mentions follow the new text; nobody is notified again.
    record_mentions(state, me.id, &message, mentions).await?;
    Ok(message)
}

/// Pins a message to the top of the chat, or unpins it. Anyone who can
/// write in the chat may do either.
pub async fn pin(state: &AppState, me: &User, id: i64, pin: bool) -> Result<Message, AppError> {
    let not_found = || AppError::NotFound("no such message".into());
    let meta = state.db.message_meta(id).await?.ok_or_else(not_found)?;
    if meta.deleted {
        return Err(not_found());
    }
    can_write(state, me, meta.conversation_id)
        .await
        .map_err(|e| match e {
            AppError::NotFound(_) => not_found(),
            other => other,
        })?;
    let pinned = state.db.message(id).await?.is_some_and(|m| m.pinned);
    if pin == pinned {
        return broadcast_update(state, &meta, id).await;
    }
    if pin && state.db.pin_count(meta.conversation_id).await? >= MAX_PINS as i64 {
        return Err(AppError::BadRequest(format!(
            "a chat can have {MAX_PINS} pinned messages; unpin one first"
        )));
    }
    state.db.set_pinned(id, pin.then_some(me.id)).await?;
    announce(state, meta.conversation_id).await?;
    broadcast_update(state, &meta, id).await
}

/// Deletes for everyone, at any time.
pub async fn delete(state: &AppState, me: &User, id: i64) -> Result<Message, AppError> {
    let meta = own_message(state, me, id).await?;
    state.db.delete_message(id).await?;
    delete_files(state, state.db.take_message_files(id).await?);
    broadcast_update(state, &meta, id).await
}

/// Records how far `me` has read and tells every member: my other devices
/// clear unread, everyone else gets a read receipt.
pub async fn mark_read(
    state: &AppState,
    me: &User,
    conversation_id: i64,
    up_to: i64,
) -> Result<(), AppError> {
    membership(state, me, conversation_id).await?;
    if let Some(last_read_id) = state.db.mark_read(conversation_id, me.id, up_to).await? {
        // My other devices always hear it; others only when both share receipts.
        let mut audience = state.db.receipt_audience(conversation_id, me.id).await?;
        audience.push(me.id);
        let event = ServerEvent::Read {
            conversation_id,
            reader: me.username.clone(),
            last_read_id,
        };
        send_all(state, &audience, &event);
    }
    Ok(())
}

pub async fn typing(state: &AppState, me: &User, conversation_id: i64) -> Result<(), AppError> {
    let members = can_write(state, me, conversation_id).await?;
    let event = ServerEvent::Typing {
        conversation_id,
        from: me.username.clone(),
    };
    for member in members.into_iter().filter(|&id| id != me.id) {
        state.hub.send(member, &event);
    }
    Ok(())
}

/// A single emoji (including joined ones such as families or flags), not text.
fn valid_emoji(emoji: &str) -> bool {
    let chars = emoji.chars().count();
    (1..=10).contains(&chars)
        && emoji.len() <= 40
        && !emoji.is_ascii()
        && !emoji
            .chars()
            .any(|c| c.is_alphanumeric() || c.is_whitespace() || c.is_control())
}

/// Sets your reaction. Reacting with the emoji you already used removes it;
/// a different one replaces it. Everyone in the chat sees the change.
pub async fn react(
    state: &AppState,
    me: &User,
    id: i64,
    emoji: Option<&str>,
) -> Result<Message, AppError> {
    let not_found = || AppError::NotFound("no such message".into());
    let meta = state.db.message_meta(id).await?.ok_or_else(not_found)?;
    if meta.deleted {
        return Err(not_found());
    }
    can_write(state, me, meta.conversation_id)
        .await
        .map_err(|e| match e {
            AppError::NotFound(_) => not_found(),
            other => other,
        })?;
    let current = state.db.reaction_of(id, me.id).await?;
    match emoji.map(str::trim) {
        Some(emoji) if current.as_deref() != Some(emoji) => {
            if !valid_emoji(emoji) {
                return Err(AppError::BadRequest("react with a single emoji".into()));
            }
            state.db.set_reaction(id, me.id, emoji).await?;
        }
        _ => state.db.remove_reaction(id, me.id).await?,
    }
    broadcast_update(state, &meta, id).await
}

#[cfg(test)]
mod tests {
    use super::{mentioned, valid_emoji};

    #[test]
    fn mentions_match_members_as_whole_words() {
        let members = [
            (1, "Sam".to_string()),
            (2, "lea_k".into()),
            (3, "me".into()),
        ];
        assert_eq!(mentioned("hi @sam and @LEA_K!", &members, 3), [1, 2]);
        assert_eq!(
            mentioned("mail sam@sam.com", &members, 3),
            Vec::<i64>::new()
        );
        assert_eq!(mentioned("@samuel @nobody", &members, 3), Vec::<i64>::new());
        assert_eq!(
            mentioned("@me talking to myself", &members, 3),
            Vec::<i64>::new()
        );
        assert_eq!(mentioned("@everyone dinner?", &members, 3), [1, 2]);
    }

    #[test]
    fn reactions_must_be_emoji() {
        for ok in ["👍", "❤️", "👨‍👩‍👧", "🇱🇧", "🙏🏽"] {
            assert!(valid_emoji(ok), "{ok}");
        }
        for bad in ["", "a", "lol", "👍 nice", "<b>", "\u{0007}"] {
            assert!(!valid_emoji(bad), "{bad:?}");
        }
    }
}
