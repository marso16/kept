//! Calm mode: quiet hours, pausing notifications, a break-through list, and
//! a summary of what arrived once it is no longer quiet.

use chrono::{DateTime, Timelike};
use chrono_tz::Tz;
use proto::{CalmSettings, QuietHours};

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
    })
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

/// Of `recipients`, those to notify now. The others are quiet: their
/// notification is held back and counted for the summary.
pub async fn filter_push(
    state: &AppState,
    recipients: &[i64],
    sender: i64,
    conversation_id: i64,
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
        if q.breaks_through || !is_quiet(&q, now) {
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
        let Ok(counts) = state.db.take_missed(user_id).await else {
            continue;
        };
        let messages: i32 = counts.iter().sum();
        if messages == 0 {
            continue;
        }
        let chats = counts.len();
        push::notify(
            state,
            vec![user_id],
            Notification {
                title: "While you were quiet".into(),
                body: format!(
                    "{messages} {} in {chats} {}",
                    if messages == 1 { "message" } else { "messages" },
                    if chats == 1 { "chat" } else { "chats" }
                ),
                tag: "quiet-summary".into(),
                url: "/".into(),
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
    fn a_pause_is_quiet_even_outside_quiet_hours() {
        let mut q = quiet("22:00", "07:00", "UTC");
        let noon = utc("2026-10-24T12:00:00Z");
        q.quiet_until = Some(noon + 60_000);
        assert!(is_quiet(&q, noon));
        q.quiet_until = Some(noon - 1);
        assert!(!is_quiet(&q, noon));
    }
}
