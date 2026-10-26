//! Polls (people vote) and shared lists (people add items and tick them
//! off), each carried by a message in the chat.

use proto::{
    MAX_ITEM_CHARS, MAX_LIST_ITEMS, MAX_POLL_OPTIONS, MAX_QUESTION_CHARS, Message, NewPoll,
    PollKind, ServerEvent,
};

use crate::AppState;
use crate::chat::{broadcast_update, can_write, notify_members, send_all};
use crate::db::{PollMeta, User};
use crate::error::AppError;

fn clean(text: &str, max: usize, what: &str) -> Result<String, AppError> {
    let text = text.trim();
    // Sealed text is longer than the words in it; the device checks those.
    let max = if text.starts_with(proto::SEALED_PREFIX) {
        8_000
    } else {
        max
    };
    if text.is_empty() {
        return Err(AppError::BadRequest(format!("{what} is empty")));
    }
    if text.chars().count() > max {
        return Err(AppError::BadRequest(format!(
            "{what} is longer than {max} characters"
        )));
    }
    Ok(text.to_owned())
}

pub async fn create(
    state: &AppState,
    me: &User,
    conversation_id: i64,
    req: &NewPoll,
) -> Result<Message, AppError> {
    let question = clean(&req.question, MAX_QUESTION_CHARS, "the question")?;
    let items = req
        .items
        .iter()
        .filter(|t| !t.trim().is_empty())
        .map(|t| clean(t, MAX_ITEM_CHARS, "an item"))
        .collect::<Result<Vec<_>, _>>()?;
    match req.kind {
        PollKind::Poll if !(2..=MAX_POLL_OPTIONS).contains(&items.len()) => {
            return Err(AppError::BadRequest(format!(
                "a poll needs 2 to {MAX_POLL_OPTIONS} options"
            )));
        }
        PollKind::List if items.len() > MAX_LIST_ITEMS => {
            return Err(AppError::BadRequest(format!(
                "a list holds at most {MAX_LIST_ITEMS} items"
            )));
        }
        _ => {}
    }
    let members = can_write(state, me, conversation_id).await?;
    let texts: Vec<&str> = std::iter::once(question.as_str())
        .chain(items.iter().map(String::as_str))
        .collect();
    crate::e2e::check_all_sealed(state, conversation_id, &texts).await?;
    let multiple = req.kind == PollKind::Poll && req.multiple;
    let message = state
        .db
        .insert_poll_message(conversation_id, me, &question, req.kind, multiple, &items)
        .await?;
    send_all(state, &members, &ServerEvent::Message(message.clone()));
    notify_members(state, me, &members, &message, &[]).await;
    Ok(message)
}

/// The poll, checked: it exists, its message is not deleted, and `me` may write in its chat.
async fn writable(
    state: &AppState,
    me: &User,
    meta: Option<PollMeta>,
) -> Result<PollMeta, AppError> {
    let not_found = || AppError::NotFound("no such poll or list".into());
    let meta = meta.ok_or_else(not_found)?;
    can_write(state, me, meta.conversation_id)
        .await
        .map_err(|e| match e {
            AppError::NotFound(_) => not_found(),
            other => other,
        })?;
    Ok(meta)
}

async fn updated(state: &AppState, meta: &PollMeta) -> Result<Message, AppError> {
    let message_meta = state
        .db
        .message_meta(meta.message_id)
        .await?
        .ok_or_else(|| AppError::NotFound("no such message".into()))?;
    broadcast_update(state, &message_meta, meta.message_id).await
}

pub async fn vote(
    state: &AppState,
    me: &User,
    poll_id: i64,
    items: &[i64],
) -> Result<Message, AppError> {
    let meta = writable(state, me, state.db.poll_meta(poll_id).await?).await?;
    if meta.kind() != PollKind::Poll {
        return Err(AppError::BadRequest("lists have no votes".into()));
    }
    if meta.closed {
        return Err(AppError::Forbidden("this poll is closed".into()));
    }
    let mut items = items.to_vec();
    items.sort_unstable();
    items.dedup();
    if !meta.multiple && items.len() > 1 {
        return Err(AppError::BadRequest("pick one option".into()));
    }
    if !state.db.set_votes(poll_id, me.id, &items).await? {
        return Err(AppError::BadRequest(
            "that option is not in this poll".into(),
        ));
    }
    updated(state, &meta).await
}

pub async fn close(state: &AppState, me: &User, poll_id: i64) -> Result<Message, AppError> {
    let meta = writable(state, me, state.db.poll_meta(poll_id).await?).await?;
    if meta.creator_id != me.id {
        return Err(AppError::Forbidden(
            "only whoever asked can close the poll".into(),
        ));
    }
    state.db.close_poll(poll_id).await?;
    updated(state, &meta).await
}

pub async fn add_item(
    state: &AppState,
    me: &User,
    poll_id: i64,
    text: &str,
) -> Result<Message, AppError> {
    let meta = writable(state, me, state.db.poll_meta(poll_id).await?).await?;
    if meta.kind() != PollKind::List {
        return Err(AppError::BadRequest(
            "items can be added to lists only".into(),
        ));
    }
    if meta.items >= MAX_LIST_ITEMS as i64 {
        return Err(AppError::BadRequest(format!(
            "a list holds at most {MAX_LIST_ITEMS} items"
        )));
    }
    let text = clean(text, MAX_ITEM_CHARS, "the item")?;
    crate::e2e::check_sealed(state, meta.conversation_id, &text, false).await?;
    state.db.add_poll_item(poll_id, me.id, &text).await?;
    updated(state, &meta).await
}

/// Ticks a list item off, or back on. Anyone in the chat may.
pub async fn set_done(
    state: &AppState,
    me: &User,
    item_id: i64,
    done: bool,
) -> Result<Message, AppError> {
    let (meta, _) = state.db.poll_of_item(item_id).await?.unzip();
    let meta = writable(state, me, meta).await?;
    if meta.kind() != PollKind::List {
        return Err(AppError::BadRequest("only list items can be ticked".into()));
    }
    state
        .db
        .set_item_done(item_id, done.then_some(me.id))
        .await?;
    updated(state, &meta).await
}

/// Whoever added an item, or started the list, may remove it.
pub async fn remove_item(state: &AppState, me: &User, item_id: i64) -> Result<Message, AppError> {
    let (meta, added_by) = state.db.poll_of_item(item_id).await?.unzip();
    let meta = writable(state, me, meta).await?;
    if meta.kind() != PollKind::List {
        return Err(AppError::BadRequest(
            "poll options cannot be removed".into(),
        ));
    }
    if added_by.flatten() != Some(me.id) && meta.creator_id != me.id {
        return Err(AppError::Forbidden(
            "only whoever added it, or started the list, can remove it".into(),
        ));
    }
    state.db.remove_poll_item(item_id).await?;
    updated(state, &meta).await
}
