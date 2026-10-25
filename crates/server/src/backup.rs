//! Database backups in the same private R2 bucket as the files, under
//! `backups/`. The dump itself is made by `deploy/backup.sh` (pg_dump inside
//! the Postgres container); these commands upload, list, fetch and prune.
//!
//! Kept: the 7 newest backups, plus the newest of each of the 4 weeks before them.

use std::collections::HashSet;

use anyhow::{Context, bail};
use chrono::{Datelike, NaiveDate, Utc};

use crate::storage::Storage;

const PREFIX: &str = "backups/";
const DAILY: usize = 7;
const WEEKLY: usize = 4;

fn storage() -> anyhow::Result<Storage> {
    Storage::from_env()?.context("backups go to R2: set the R2_* values in .env")
}

/// "backups/kept-2026-10-25T0330Z.dump" -> its date.
fn date_of(key: &str) -> Option<NaiveDate> {
    let name = key.strip_prefix(PREFIX)?.strip_prefix("kept-")?;
    NaiveDate::parse_from_str(name.get(..10)?, "%Y-%m-%d").ok()
}

/// Which keys to delete under the retention rule. Keys sort by time, since
/// the timestamp is in the name.
fn to_prune(keys: &[String]) -> Vec<String> {
    let mut dated: Vec<(&String, NaiveDate)> =
        keys.iter().filter_map(|k| Some((k, date_of(k)?))).collect();
    dated.sort_by(|a, b| b.0.cmp(a.0));
    let mut weeks = HashSet::new();
    let mut prune = Vec::new();
    for (i, (key, date)) in dated.into_iter().enumerate() {
        if i < DAILY {
            continue;
        }
        let week = date.iso_week();
        if weeks.len() < WEEKLY && weeks.insert((week.year(), week.week())) {
            continue;
        }
        prune.push(key.clone());
    }
    prune
}

/// Uploads a dump made by `deploy/backup.sh`, then prunes old backups.
pub async fn upload(path: &str) -> anyhow::Result<()> {
    let bytes = std::fs::read(path).with_context(|| format!("reading {path}"))?;
    // pg_dump's custom format starts with "PGDMP"; refuse anything else (an empty or failed dump).
    if !bytes.starts_with(b"PGDMP") {
        bail!("{path} is not a pg_dump file; not uploading it");
    }
    let storage = storage()?;
    let key = format!("{PREFIX}kept-{}.dump", Utc::now().format("%Y-%m-%dT%H%MZ"));
    storage
        .put(&key, &bytes, "application/octet-stream")
        .await?;
    println!("uploaded {key} ({} KB)", bytes.len() / 1024);

    let keys: Vec<String> = storage
        .list(PREFIX)
        .await?
        .into_iter()
        .map(|(k, _)| k)
        .collect();
    for old in to_prune(&keys) {
        storage.delete(&old).await?;
        println!("removed old {old}");
    }
    Ok(())
}

pub async fn list() -> anyhow::Result<()> {
    let mut objects = storage()?.list(PREFIX).await?;
    objects.sort();
    if objects.is_empty() {
        println!("no backups yet");
    }
    for (key, size) in objects {
        println!(
            "{:<44} {:>8} KB",
            key.trim_start_matches(PREFIX),
            size / 1024
        );
    }
    Ok(())
}

/// Saves backup `name` (as `list` prints it, or "latest") to `dest`.
pub async fn download(name: &str, dest: &str) -> anyhow::Result<()> {
    let storage = storage()?;
    let key = if name == "latest" {
        let mut keys: Vec<String> = storage
            .list(PREFIX)
            .await?
            .into_iter()
            .map(|(k, _)| k)
            .filter(|k| date_of(k).is_some())
            .collect();
        keys.sort();
        keys.pop().context("no backups yet")?
    } else {
        format!("{PREFIX}{}", name.trim_start_matches(PREFIX))
    };
    let bytes = storage.get(&key).await?;
    std::fs::write(dest, &bytes).with_context(|| format!("writing {dest}"))?;
    println!("saved {key} to {dest} ({} KB)", bytes.len() / 1024);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(date: &str) -> String {
        format!("{PREFIX}kept-{date}T0330Z.dump")
    }

    #[test]
    fn keeps_a_week_of_dailies_and_four_weeklies() {
        // 60 nightly backups, newest last.
        let start = NaiveDate::from_ymd_opt(2026, 8, 1).unwrap();
        let keys: Vec<String> = (0..60)
            .map(|d| key(&(start + chrono::Days::new(d)).to_string()))
            .collect();
        let prune: HashSet<String> = to_prune(&keys).into_iter().collect();
        let kept: Vec<&String> = keys.iter().filter(|k| !prune.contains(*k)).collect();
        assert_eq!(kept.len(), DAILY + WEEKLY);
        // The newest seven all stay.
        assert!(keys[53..].iter().all(|k| !prune.contains(k)));
        // Nothing else in the bucket is touched.
        assert!(to_prune(&["backups/notes.txt".to_owned()]).is_empty());
    }

    #[test]
    fn few_backups_are_all_kept() {
        let keys: Vec<String> = ["2026-10-20", "2026-10-21", "2026-10-22"]
            .iter()
            .map(|d| key(d))
            .collect();
        assert!(to_prune(&keys).is_empty());
    }
}
