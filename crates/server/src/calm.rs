//! Calm mode: quiet hours, pausing notifications, a break-through list, a
//! summary of what arrived once it is no longer quiet, and an optional daily
//! digest that replaces per-message notifications.

use chrono::{DateTime, NaiveTime, TimeZone, Timelike};
use chrono_tz::Tz;
use proto::{CalmSettings, DigestSettings, QuietHours};

use crate::AppState;
use crate::conversations::announce;
use crate::db::{QuietRow, User, now_millis};
use crate::error::AppError;
use crate::push::{self, Notification};

/// Longest pause: a week.
const MAX_PAUSE_MINUTES: i64 = 7 * 24 * 60;

pub fn parse_hhmm(s: &str) -> Option<i16> {
    let (h, m) = s.trim().split_once(':')?;
    let (h, m): (i16, i16) = (h.parse().ok()?, m.parse().ok()?);
    ((0..24).contains(&h) && (0..60).contains(&m)).then_some(h * 60 + m)
}

pub fn format_hhmm(minutes: i16) -> String {
    format!("{:02}:{:02}", minutes / 60, minutes % 60)
}

/// Quiet right now: paused, or inside quiet hours in the user's own timezone.
/// Hours may wrap past midnight (22:00 to 07:00).
pub fn is_quiet(q: &QuietRow, now_ms: i64) -> bool {
    if q.quiet_until.is_some_and(|until| until > now_ms) {
        return true;
    }
    if !q.quiet_enabled || q.quiet_start == q.quiet_end {
        return false;
    }
    let tz: Tz = q.timezone.parse().unwrap_or(Tz::UTC);
    let Some(now) = DateTime::from_timestamp_millis(now_ms) else {
        return false;
    };
    let local = now.with_timezone(&tz);
    let minute = (local.hour() * 60 + local.minute()) as i16;
    if q.quiet_start < q.quiet_end {
        q.quiet_start <= minute && minute < q.quiet_end
    } else {
        minute >= q.quiet_start || minute < q.quiet_end
    }
}

pub async fn settings(state: &AppState, me: &User) -> Result<CalmSettings, AppError> {
    let q = state.db.quiet_settings(me.id).await?;
    let now = now_millis();
    Ok(CalmSettings {
        quiet_enabled: q.quiet_enabled,
        quiet_start: format_hhmm(q.quiet_start),
        quiet_end: format_hhmm(q.quiet_end),
        timezone: q.timezone.clone(),
        paused_until: q.quiet_until.filter(|&until| until > now),
        quiet_now: is_quiet(&q, now),
        break_through: state.db.break_through_names(me.id).await?,
        digest_enabled: q.digest_enabled,
        digest_time: format_hhmm(q.digest_time),
        mentions_break_through: q.mentions_break_through,
    })
}

pub async fn set_digest(
    state: &AppState,
    me: &User,
    digest: &DigestSettings,
) -> Result<CalmSettings, AppError> {
    let time = parse_hhmm(&digest.time)
        .ok_or_else(|| AppError::BadRequest("times look like 18:00".into()))?;
    let timezone = digest.timezone.as_deref().filter(|tz| !tz.is_empty());
    if timezone.is_some_and(|tz| tz.parse::<Tz>().is_err()) {
        return Err(AppError::BadRequest("unknown timezone".into()));
    }
    state
        .db
        .set_digest(me.id, digest.enabled, time, timezone)
        .await?;
    settings(state, me).await
}

pub async fn set_mentions(state: &AppState, me: &User, on: bool) -> Result<CalmSettings, AppError> {
    state.db.set_mentions_break_through(me.id, on).await?;
    settings(state, me).await
}

/// When today's digest is due (Unix ms), if it has not been sent since.
pub fn digest_due(q: &QuietRow, now_ms: i64) -> Option<i64> {
    if !q.digest_enabled {
        return None;
    }
    let tz: Tz = q.timezone.parse().unwrap_or(Tz::UTC);
    let now = DateTime::from_timestamp_millis(now_ms)?.with_timezone(&tz);
    let time =
        NaiveTime::from_hms_opt((q.digest_time / 60) as u32, (q.digest_time % 60) as u32, 0)?;
    // On a clock change the time may not exist; then it is due an hour later.
    let local = now.date_naive().and_time(time);
    let moment = tz
        .from_local_datetime(&local)
        .earliest()
        .or_else(|| {
            tz.from_local_datetime(&(local + chrono::Duration::hours(1)))
                .earliest()
        })?
        .timestamp_millis();
    (now_ms >= moment && q.digest_sent_at.is_none_or(|sent| sent < moment)).then_some(moment)
}

pub async fn set_quiet_hours(
    state: &AppState,
    me: &User,
    hours: &QuietHours,
) -> Result<CalmSettings, AppError> {
    let bad_time = || AppError::BadRequest("times look like 22:00".into());
    let start = parse_hhmm(&hours.start).ok_or_else(bad_time)?;
    let end = parse_hhmm(&hours.end).ok_or_else(bad_time)?;
    if hours.timezone.parse::<Tz>().is_err() {
        return Err(AppError::BadRequest("unknown timezone".into()));
    }
    state
        .db
        .set_quiet_hours(me.id, hours.enabled, start, end, &hours.timezone)
        .await?;
    settings(state, me).await
}

/// Pauses notifications for `minutes`; 0 resumes them.
pub async fn pause(state: &AppState, me: &User, minutes: i64) -> Result<CalmSettings, AppError> {
    let until = (minutes > 0).then(|| now_millis() + minutes.min(MAX_PAUSE_MINUTES) * 60_000);
    state.db.set_quiet_until(me.id, until).await?;
    settings(state, me).await
}

/// Lets a contact notify you while it is quiet (or stops it).
pub async fn set_break_through(
    state: &AppState,
    me: &User,
    username: &str,
    on: bool,
) -> Result<CalmSettings, AppError> {
    let not_contact = || AppError::Forbidden(format!("{username} is not one of your contacts"));
    let other = state
        .db
        .user_by_name(username)
        .await?
        .ok_or_else(not_contact)?;
    if on && !state.db.are_contacts(me.id, other.id).await? {
        return Err(not_contact());
    }
    state.db.set_break_through(me.id, other.id, on).await?;
    settings(state, me).await
}

/// Read receipts are reciprocal, so changing them changes what others see:
/// every conversation the user is in refreshes for its members.
pub async fn set_receipts(state: &AppState, me: &User, show: bool) -> Result<(), AppError> {
    state.db.set_read_receipts(me.id, show).await?;
    for id in state.db.conversation_ids(me.id).await? {
        announce(state, id).await?;
    }
    Ok(())
}

/// What a notification is for: digests hold messages, never calls.
#[derive(Clone, Copy)]
pub enum Ping<'a> {
    /// `mentioned` may break through quiet, for those who allow it.
    Message {
        mentioned: &'a [i64],
    },
    Call,
}

/// Of `recipients`, those to notify now. The others are quiet (or waiting for
/// their digest): their notification is held back and counted for the summary.
pub async fn filter_push(
    state: &AppState,
    recipients: &[i64],
    sender: i64,
    conversation_id: i64,
    ping: Ping<'_>,
) -> Vec<i64> {
    let rows = match state.db.quiet_for(recipients, sender).await {
        Ok(rows) => rows,
        Err(e) => {
            tracing::warn!("loading quiet settings: {e}");
            return recipients.to_vec();
        }
    };
    let now = now_millis();
    let mut notify_now = Vec::new();
    for q in rows {
        let (held, mention) = match ping {
            Ping::Message { mentioned } => (
                is_quiet(&q, now) || q.digest_enabled,
                q.mentions_break_through && mentioned.contains(&q.user_id),
            ),
            Ping::Call => (is_quiet(&q, now), false),
        };
        if q.breaks_through || mention || !held {
            notify_now.push(q.user_id);
        } else if let Err(e) = state.db.record_missed(q.user_id, conversation_id).await {
            tracing::warn!("holding back a notification: {e}");
        }
    }
    notify_now
}

/// Whether a user is quiet now (for notifications other than messages).
pub async fn quiet_now(state: &AppState, user_id: i64) -> bool {
    match state.db.quiet_settings(user_id).await {
        Ok(q) => is_quiet(&q, now_millis()),
        Err(_) => false,
    }
}

/// For users no longer quiet: one notification summing up what they missed.
/// With the digest on, that waits for the digest time instead.
pub async fn send_summaries(state: &AppState) {
    let users = match state.db.users_with_missed().await {
        Ok(users) => users,
        Err(e) => {
            tracing::warn!("loading quiet summaries: {e}");
            return;
        }
    };
    let now = now_millis();
    for user_id in users {
        let Ok(q) = state.db.quiet_settings(user_id).await else {
            continue;
        };
        if is_quiet(&q, now) {
            continue;
        }
        let digest = q.digest_enabled;
        if digest && digest_due(&q, now).is_none() {
            continue;
        }
        let Ok(counts) = state.db.take_missed(user_id).await else {
            continue;
        };
        let messages: i32 = counts.iter().map(|(_, n)| n).sum();
        if messages == 0 {
            continue;
        }
        let chats = counts.len();
        let mut body = format!(
            "{messages} {} in {chats} {}",
            if messages == 1 { "message" } else { "messages" },
            if chats == 1 { "chat" } else { "chats" }
        );
        // Busiest chats first, by name.
        let mut counts = counts;
        counts.sort_by_key(|&(_, n)| std::cmp::Reverse(n));
        let ids: Vec<i64> = counts.iter().map(|&(id, _)| id).collect();
        if let Ok(names) = state.db.chat_names(user_id, &ids).await {
            let named: Vec<&str> = ids
                .iter()
                .filter_map(|id| names.iter().find(|(c, _)| c == id).map(|(_, n)| n.as_str()))
                .take(4)
                .collect();
            if !named.is_empty() {
                body.push_str(": ");
                body.push_str(&named.join(", "));
                if chats > named.len() {
                    body.push_str(" and more");
                }
            }
        }
        if digest && let Err(e) = state.db.mark_digest_sent(user_id).await {
            tracing::warn!("marking the digest sent: {e}");
        }
        push::notify(
            state,
            vec![user_id],
            Notification {
                title: if digest {
                    "Your daily digest".into()
                } else {
                    "While you were quiet".into()
                },
                body,
                tag: "quiet-summary".into(),
                url: "/".into(),
                ..Default::default()
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn quiet(start: &str, end: &str, tz: &str) -> QuietRow {
        QuietRow {
            user_id: 1,
            quiet_enabled: true,
            quiet_start: parse_hhmm(start).unwrap(),
            quiet_end: parse_hhmm(end).unwrap(),
            timezone: tz.into(),
            quiet_until: None,
            breaks_through: false,
            digest_enabled: false,
            digest_time: 1080,
            digest_sent_at: None,
            mentions_break_through: false,
        }
    }

    /// Unix ms for a UTC date and time.
    fn utc(s: &str) -> i64 {
        DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis()
    }

    #[test]
    fn times_parse_and_format() {
        assert_eq!(parse_hhmm("22:00"), Some(1320));
        assert_eq!(parse_hhmm("7:05"), Some(425));
        assert_eq!(parse_hhmm("24:00"), None);
        assert_eq!(parse_hhmm("12:60"), None);
        assert_eq!(parse_hhmm("noon"), None);
        assert_eq!(format_hhmm(425), "07:05");
    }

    #[test]
    fn quiet_hours_wrap_past_midnight() {
        let q = quiet("22:00", "07:00", "UTC");
        assert!(is_quiet(&q, utc("2026-10-23T23:30:00Z")));
        assert!(is_quiet(&q, utc("2026-10-24T06:59:00Z")));
        assert!(!is_quiet(&q, utc("2026-10-24T07:00:00Z")));
        assert!(!is_quiet(&q, utc("2026-10-24T12:00:00Z")));
    }

    #[test]
    fn quiet_hours_use_the_users_timezone() {
        // 20:30 UTC is 23:30 in Beirut (UTC+3 in October).
        let q = quiet("22:00", "07:00", "Asia/Beirut");
        assert!(is_quiet(&q, utc("2026-10-23T20:30:00Z")));
        assert!(!is_quiet(&q, utc("2026-10-23T12:00:00Z")));
    }

    #[test]
    fn the_digest_is_due_once_a_day_after_its_time() {
        // 18:00 in Beirut is 15:00 UTC in October.
        let mut q = quiet("22:00", "07:00", "Asia/Beirut");
        q.digest_enabled = true;
        let moment = utc("2026-10-24T15:00:00Z");
        assert_eq!(digest_due(&q, utc("2026-10-24T14:59:00Z")), None);
        assert_eq!(digest_due(&q, utc("2026-10-24T15:01:00Z")), Some(moment));
        q.digest_sent_at = Some(utc("2026-10-24T15:01:00Z"));
        assert_eq!(digest_due(&q, utc("2026-10-24T18:00:00Z")), None);
        // The next day it is due again, at 18:00 local even though the clocks
        // went back overnight (Beirut is UTC+2 from October 25).
        assert_eq!(digest_due(&q, utc("2026-10-25T15:30:00Z")), None);
        assert_eq!(
            digest_due(&q, utc("2026-10-25T16:30:00Z")),
            Some(utc("2026-10-25T16:00:00Z"))
        );
        q.digest_enabled = false;
        assert_eq!(digest_due(&q, utc("2026-10-25T16:30:00Z")), None);
    }

    #[test]
    fn a_pause_is_quiet_even_outside_quiet_hours() {
        let mut q = quiet("22:00", "07:00", "UTC");
        let noon = utc("2026-10-24T12:00:00Z");
        q.quiet_until = Some(noon + 60_000);
        assert!(is_quiet(&q, noon));
        q.quiet_until = Some(noon - 1);
        assert!(!is_quiet(&q, noon));
    }
}
