//! Database backups in the same private R2 bucket as the files, under
//! `backups/`. The dump itself is made by `deploy/backup.sh` (pg_dump inside
//! the Postgres container); these commands upload, list, fetch and prune.
//!
//! Kept: the newest backup of each of the last 7 days that have one, plus
//! the newest of each of the 4 weeks before them. Backups saved with
//! `backup-keep` (under backups/saved/) are never pruned.
//!
//! Backups are encrypted (AES-256-GCM) before they leave the server, with a
//! key in a file outside the project (BACKUP_KEY_FILE, default
//! ~/.kept-backup.key). Whoever can read the bucket cannot read the backups.
//! Without the key the backups cannot be restored, so a copy of it belongs
//! somewhere safe off this server.

use std::collections::HashSet;
use std::path::PathBuf;

use anyhow::{Context, bail};
use chrono::{Datelike, NaiveDate, Utc};
use openssl::symm::{Cipher, decrypt_aead, encrypt_aead};
use rand_core::{OsRng, RngCore};

use crate::storage::Storage;

const PREFIX: &str = "backups/";
const DAILY: usize = 7;
const WEEKLY: usize = 4;

/// Starts every encrypted backup; then the nonce, the data and the tag.
const MAGIC: &[u8] = b"KEPTENC1";
const NONCE: usize = 12;
const TAG: usize = 16;

fn key_path() -> PathBuf {
    match std::env::var("BACKUP_KEY_FILE") {
        Ok(path) if !path.is_empty() => PathBuf::from(path),
        _ => PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".kept-backup.key"),
    }
}

/// The key file holds 64 hex characters.
fn load_key() -> anyhow::Result<[u8; 32]> {
    let path = key_path();
    let text = std::fs::read_to_string(&path).with_context(|| {
        format!(
            "no backup key at {} (make one with: server backup-key-new)",
            path.display()
        )
    })?;
    let text = text.trim();
    let mut key = [0u8; 32];
    if text.len() != 64 {
        bail!("{} is not a backup key", path.display());
    }
    for (i, byte) in key.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16)
            .with_context(|| format!("{} is not a backup key", path.display()))?;
    }
    Ok(key)
}

/// Makes the key file, readable only by this user. Never replaces one: the
/// old backups would become unreadable. The key itself is not printed.
pub fn new_key() -> anyhow::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    let path = key_path();
    let mut key = [0u8; 32];
    OsRng.fill_bytes(&mut key);
    let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .with_context(|| format!("{} already exists or cannot be made", path.display()))?;
    writeln!(file, "{hex}")?;
    println!("made {}", path.display());
    println!("Keep a copy of this file somewhere safe off this server (a password manager).");
    println!("Without it, the backups cannot be restored.");
    Ok(())
}

fn seal(key: &[u8; 32], plain: &[u8]) -> anyhow::Result<Vec<u8>> {
    let mut nonce = [0u8; NONCE];
    OsRng.fill_bytes(&mut nonce);
    let mut tag = [0u8; TAG];
    let data = encrypt_aead(
        Cipher::aes_256_gcm(),
        key,
        Some(&nonce),
        MAGIC,
        plain,
        &mut tag,
    )?;
    let mut out = Vec::with_capacity(MAGIC.len() + NONCE + data.len() + TAG);
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&data);
    out.extend_from_slice(&tag);
    Ok(out)
}

/// Encrypted backups are decrypted; older plain dumps pass through unchanged.
fn open(key: impl FnOnce() -> anyhow::Result<[u8; 32]>, bytes: Vec<u8>) -> anyhow::Result<Vec<u8>> {
    let Some(rest) = bytes.strip_prefix(MAGIC) else {
        return Ok(bytes);
    };
    if rest.len() < NONCE + TAG {
        bail!("the backup is cut short");
    }
    let (nonce, rest) = rest.split_at(NONCE);
    let (data, tag) = rest.split_at(rest.len() - TAG);
    decrypt_aead(
        Cipher::aes_256_gcm(),
        &key()?,
        Some(nonce),
        MAGIC,
        data,
        tag,
    )
    .context("could not decrypt the backup: wrong key, or the file was changed")
}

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
    let mut days = HashSet::new();
    let mut weeks = HashSet::new();
    let mut prune = Vec::new();
    for (key, date) in dated {
        // Newest first: the first backup seen for a day is that day's newest.
        if days.len() < DAILY {
            if days.insert(date) {
                continue;
            }
            prune.push(key.clone());
            continue;
        }
        if days.contains(&date) {
            prune.push(key.clone());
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

/// Copies backup `name` to backups/saved/ (encrypted), where pruning never
/// removes it; for a backup worth keeping, such as one from before an incident.
pub async fn keep(name: &str) -> anyhow::Result<()> {
    let storage = storage()?;
    let name = name.trim_start_matches(PREFIX);
    let plain = open(load_key, storage.get(&format!("{PREFIX}{name}")).await?)?;
    let base = name.trim_end_matches(".enc").trim_end_matches(".dump");
    let key = format!("{PREFIX}saved/{base}.dump.enc");
    storage
        .put(
            &key,
            &seal(&load_key()?, &plain)?,
            "application/octet-stream",
        )
        .await?;
    println!(
        "saved {key}; it is never pruned (delete it in the R2 dashboard when no longer needed)"
    );
    Ok(())
}

/// Uploads a dump made by `deploy/backup.sh`, then prunes old backups.
pub async fn upload(path: &str) -> anyhow::Result<()> {
    let bytes = std::fs::read(path).with_context(|| format!("reading {path}"))?;
    // pg_dump's custom format starts with "PGDMP"; refuse anything else (an empty or failed dump).
    if !bytes.starts_with(b"PGDMP") {
        bail!("{path} is not a pg_dump file; not uploading it");
    }
    let sealed = seal(&load_key()?, &bytes)?;
    let storage = storage()?;
    let key = format!(
        "{PREFIX}kept-{}.dump.enc",
        Utc::now().format("%Y-%m-%dT%H%MZ")
    );
    storage
        .put(&key, &sealed, "application/octet-stream")
        .await?;
    println!("uploaded {key}, encrypted ({} KB)", sealed.len() / 1024);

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
    let bytes = open(load_key, storage.get(&key).await?)?;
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
    fn encrypted_backups_open_with_the_key_only() {
        let key = [7u8; 32];
        let dump = b"PGDMP the database".to_vec();
        let sealed = seal(&key, &dump).unwrap();
        assert!(sealed.starts_with(MAGIC));
        assert!(!sealed.windows(5).any(|w| w == b"PGDMP"));
        assert_eq!(open(|| Ok(key), sealed.clone()).unwrap(), dump);
        assert!(open(|| Ok([8u8; 32]), sealed.clone()).is_err());
        let mut changed = sealed;
        let last = changed.len() - 1;
        changed[last] ^= 1;
        assert!(open(|| Ok(key), changed).is_err());
        // Older, plain dumps still restore, without needing a key.
        assert_eq!(open(|| bail!("no key"), dump.clone()).unwrap(), dump);
    }

    #[test]
    fn encrypted_names_keep_their_date() {
        let k = format!("{PREFIX}kept-2026-10-26T0330Z.dump.enc");
        assert_eq!(date_of(&k), NaiveDate::from_ymd_opt(2026, 10, 26));
    }

    #[test]
    fn several_backups_a_day_keep_the_newest_of_each_day() {
        let keys: Vec<String> = [
            "2026-10-20T0330Z",
            "2026-10-21T0330Z",
            "2026-10-21T1200Z",
            "2026-10-21T1800Z",
            "2026-10-22T0330Z",
        ]
        .iter()
        .map(|t| format!("{PREFIX}kept-{t}.dump.enc"))
        .collect();
        let prune = to_prune(&keys);
        assert_eq!(prune.len(), 2);
        assert!(
            prune
                .iter()
                .all(|k| k.contains("2026-10-21T") && !k.contains("1800Z"))
        );
        // Saved backups are never touched.
        assert!(to_prune(&[format!("{PREFIX}saved/kept-2026-01-01T0000Z.dump.enc")]).is_empty());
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
