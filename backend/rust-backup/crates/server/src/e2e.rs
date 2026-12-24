//! End-to-end encryption, the server's part: it never sees message text or
//! private keys. It checks that what devices send is sealed for the right
//! chat and its current key, hands out public keys and locked chat keys, and
//! stores each account's private key locked with a key only devices can make.

use hmac::{Hmac, Mac};
use proto::{
    AccountKeys, ConversationKeys, EpochKey, KeySetup, MyKey, NewConversationKey, Prelogin,
    PublicKey, sealed_target,
};
use sha2::Sha256;

use crate::AppState;
use crate::auth::{AuthUser, check_new_password, hash_password};
use crate::conversations::membership;
use crate::db::User;
use crate::error::AppError;

const UPDATE_APP: &str = "Kept now encrypts every message end to end. Update Kept (or reload the page) to keep chatting.";

/// Sealed text must belong to this chat and, unless `any_epoch`, use its
/// current key (otherwise the device fetches the new key and seals again).
pub async fn check_sealed(
    state: &AppState,
    conversation_id: i64,
    text: &str,
    any_epoch: bool,
) -> Result<(), AppError> {
    let Some((conversation, epoch)) = sealed_target(text) else {
        return Err(AppError::BadRequest(UPDATE_APP.into()));
    };
    if conversation != conversation_id {
        return Err(AppError::BadRequest(
            "that message was sealed for another chat".into(),
        ));
    }
    if any_epoch {
        return Ok(());
    }
    match state.db.current_epoch(conversation_id).await? {
        Some(current) if current == epoch => Ok(()),
        _ => Err(AppError::Conflict(
            "this chat's keys changed; seal it again with the new key".into(),
        )),
    }
}

/// Every item of a poll or list, sealed the same way.
pub async fn check_all_sealed(
    state: &AppState,
    conversation_id: i64,
    texts: &[&str],
) -> Result<(), AppError> {
    for text in texts {
        check_sealed(state, conversation_id, text, false).await?;
        if text.len() > proto::MAX_SEALED_CHARS {
            return Err(AppError::BadRequest("that is too long".into()));
        }
    }
    Ok(())
}

// ---------- account keys ----------

fn b64ish(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
}

/// Keys as a device sends them: well-formed and of sensible size.
pub fn check_keys(keys: &AccountKeys) -> Result<(), AppError> {
    let ok = b64ish(&keys.salt, 64)
        && b64ish(&keys.public_key, 512)
        && b64ish(&keys.key_box, 4096)
        && keys.recovery.len() <= 20
        && keys
            .recovery
            .iter()
            .all(|r| b64ish(&r.verifier, 128) && b64ish(&r.key_box, 4096));
    if !ok {
        return Err(AppError::BadRequest("those keys are not valid".into()));
    }
    Ok(())
}

/// (code hash, locked key) pairs for storing.
pub fn recovery_rows(keys: &AccountKeys) -> Vec<(String, String)> {
    keys.recovery
        .iter()
        .map(|r| (crate::recovery::hash_code(&r.verifier), r.key_box.clone()))
        .collect()
}

/// How a device turns this account's password into keys. Unknown names get
/// a made-up but stable answer, so this does not tell who has an account.
pub async fn prelogin(state: &AppState, username: &str) -> Result<Prelogin, AppError> {
    if let Some((kdf, salt)) = state.db.prelogin(username).await? {
        if let Some(salt) = salt {
            return Ok(Prelogin { kdf, salt });
        }
        if kdf == "legacy" {
            return Ok(Prelogin {
                kdf,
                salt: String::new(),
            });
        }
    }
    let secret = state.db.server_secret("prelogin").await?;
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("any key length");
    mac.update(username.to_lowercase().as_bytes());
    let bytes = mac.finalize().into_bytes();
    Ok(Prelogin {
        kdf: "v1".into(),
        salt: crate::push::b64url(&bytes[..16]),
    })
}

pub async fn my_key(state: &AppState, me: &User) -> Result<MyKey, AppError> {
    let (kdf, salt, public_key, key_box) = state.db.account_keys(me.id).await?;
    Ok(MyKey {
        kdf,
        salt,
        public_key,
        key_box,
    })
}

/// An account from before encryption gets its keys (on its first sign-in
/// with an updated device), proving the password it had.
pub async fn setup(state: &AppState, auth: &AuthUser, req: &KeySetup) -> Result<(), AppError> {
    let (kdf, ..) = state.db.account_keys(auth.user.id).await?;
    if kdf != "legacy" {
        return Err(AppError::Conflict("this account already has keys".into()));
    }
    check_keys(&req.keys)?;
    check_new_password(&req.new_password)?;
    crate::account::confirm_password(state, &auth.user, &req.password).await?;
    let new = req.new_password.clone();
    let hash = tokio::task::spawn_blocking(move || hash_password(&new)).await??;
    state
        .db
        .set_account_keys(
            auth.user.id,
            &hash,
            &req.keys.salt,
            &req.keys.public_key,
            &req.keys.key_box,
            &recovery_rows(&req.keys),
        )
        .await?;
    tracing::info!(username = %auth.user.username, "account keys set up");
    Ok(())
}

// ---------- chat keys ----------

pub async fn member_keys(
    state: &AppState,
    me: &User,
    conversation_id: i64,
) -> Result<Vec<PublicKey>, AppError> {
    membership(state, me, conversation_id).await?;
    Ok(state
        .db
        .member_keys(conversation_id)
        .await?
        .into_iter()
        .map(|(_, username, public_key)| PublicKey {
            username,
            public_key,
        })
        .collect())
}

pub async fn conversation_keys(
    state: &AppState,
    me: &User,
    conversation_id: i64,
) -> Result<ConversationKeys, AppError> {
    membership(state, me, conversation_id).await?;
    Ok(ConversationKeys {
        current: state.db.current_epoch(conversation_id).await?,
        newest: state.db.newest_epoch(conversation_id).await?,
        keys: state
            .db
            .my_conversation_keys(conversation_id, me.id)
            .await?
            .into_iter()
            .map(|(epoch, wrapped)| EpochKey { epoch, wrapped })
            .collect(),
    })
}

/// A device made the chat's next key and locked it for every member.
pub async fn add_conversation_key(
    state: &AppState,
    me: &User,
    conversation_id: i64,
    req: &NewConversationKey,
) -> Result<(), AppError> {
    membership(state, me, conversation_id).await?;
    let members = state.db.member_keys(conversation_id).await?;
    let mut rows = Vec::with_capacity(req.keys.len());
    for key in &req.keys {
        if !b64ish(&key.wrapped, 1024) {
            return Err(AppError::BadRequest("those keys are not valid".into()));
        }
        let Some((id, ..)) = members
            .iter()
            .find(|(_, name, _)| name.eq_ignore_ascii_case(&key.username))
        else {
            return Err(AppError::Conflict(
                "the chat's members changed; make the key again".into(),
            ));
        };
        rows.push((*id, key.wrapped.clone()));
    }
    state
        .db
        .add_conversation_key(conversation_id, req.epoch, &rows)
        .await?
        .map_err(|why| AppError::Conflict(why.into()))
}

/// After switching to end-to-end encryption: deletes every message stored
/// readable (from before), with their files. Asks first unless `yes`.
pub async fn purge_unsealed(database_url: &str, yes: bool) -> anyhow::Result<()> {
    use std::io::Write;
    let db = crate::db::Db::connect(database_url).await?;
    if !yes {
        print!(
            "This deletes every message sent before end-to-end encryption, and their files, for good.\n\
             Type the word delete to continue: "
        );
        std::io::stdout().flush()?;
        let mut answer = String::new();
        std::io::stdin().read_line(&mut answer)?;
        if answer.trim() != "delete" {
            println!("Cancelled.");
            return Ok(());
        }
    }
    let (messages, files) = db.purge_unsealed().await?;
    let mut removed = 0;
    if let Some(storage) = crate::storage::Storage::from_env()? {
        for file in &files {
            storage.delete(&file.object_key).await.ok();
            if file.has_thumb {
                storage
                    .delete(&crate::storage::thumb_key(&file.object_key))
                    .await
                    .ok();
            }
            removed += 1;
        }
    }
    println!("Deleted {messages} readable messages and {removed} of their files.");
    Ok(())
}
