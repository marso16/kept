//! Searching message text across the user's conversations.

use std::time::Duration;

use proto::Message;

use crate::AppState;
use crate::db::User;
use crate::error::AppError;

const RESULTS: i64 = 30;
const SEARCHES_PER_MINUTE: usize = 60;

/// Turns what the user typed into a Postgres tsquery: every word must match,
/// as a prefix ("hel" finds "hello"). Only letters and digits are kept, so the
/// input cannot inject tsquery syntax.
pub fn to_tsquery(input: &str) -> Option<String> {
    let words: Vec<String> = input
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .take(8)
        .map(|w| format!("{}:*", w.to_lowercase()))
        .collect();
    let letters: usize = words.iter().map(|w| w.chars().count() - 2).sum();
    (letters >= 2).then(|| words.join(" & "))
}

pub async fn search(
    state: &AppState,
    me: &User,
    query: &str,
    conversation: Option<i64>,
    before: Option<i64>,
) -> Result<Vec<Message>, AppError> {
    let Some(tsquery) = to_tsquery(query) else {
        return Ok(Vec::new());
    };
    if !state.limiter.hit(
        &format!("search:{}", me.id),
        SEARCHES_PER_MINUTE,
        Duration::from_secs(60),
    ) {
        return Err(AppError::TooManyRequests);
    }
    Ok(state
        .db
        .search_messages(me.id, &tsquery, conversation, before, RESULTS)
        .await?)
}

#[cfg(test)]
mod tests {
    use super::to_tsquery;

    #[test]
    fn queries_keep_only_words() {
        assert_eq!(
            to_tsquery("Hello world").as_deref(),
            Some("hello:* & world:*")
        );
        assert_eq!(
            to_tsquery("it's 8pm!").as_deref(),
            Some("it:* & s:* & 8pm:*")
        );
        assert_eq!(to_tsquery("مرحبا").as_deref(), Some("مرحبا:*"));
        assert_eq!(
            to_tsquery("a & b | !c:*").as_deref(),
            Some("a:* & b:* & c:*")
        );
        assert_eq!(to_tsquery("x"), None);
        assert_eq!(to_tsquery("  ...  "), None);
    }
}
