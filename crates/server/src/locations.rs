//! Sharing where you are: a place sent once, or a live location that moves
//! for 15 minutes, an hour or 8 hours (while Kept is open on the phone).
//!
//! Maps are OpenStreetMap tiles fetched through this server, so OpenStreetMap
//! never learns who is looking at which place; tiles are cached a while.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use proto::{Message, MoveLocation, ServerEvent, ShareLocation};

use crate::AppState;
use crate::chat::{broadcast_update, can_write, notify_members, send_all};
use crate::db::User;
use crate::error::AppError;

/// How long a live location can run, in minutes.
const LIVE_CHOICES: [u32; 3] = [15, 60, 480];
/// Position updates allowed per live location in a window (the app sends
/// one every 15 seconds or so at most).
const MOVES: usize = 20;
const MOVES_WINDOW: Duration = Duration::from_secs(60);

fn place(
    lat_e6: i32,
    lon_e6: i32,
    accuracy_m: Option<i32>,
) -> Result<(i32, i32, Option<i32>), AppError> {
    if !(-90_000_000..=90_000_000).contains(&lat_e6)
        || !(-180_000_000..=180_000_000).contains(&lon_e6)
    {
        return Err(AppError::BadRequest("that place is not on the map".into()));
    }
    Ok((lat_e6, lon_e6, accuracy_m.map(|a| a.clamp(0, 100_000))))
}

pub async fn share(
    state: &AppState,
    me: &User,
    conversation_id: i64,
    req: &ShareLocation,
) -> Result<Message, AppError> {
    let spot = place(req.lat_e6, req.lon_e6, req.accuracy_m)?;
    if req.live_minutes.is_some_and(|m| !LIVE_CHOICES.contains(&m)) {
        return Err(AppError::BadRequest(
            "live sharing lasts 15 minutes, an hour or 8 hours".into(),
        ));
    }
    let members = can_write(state, me, conversation_id).await?;
    let message = state
        .db
        .insert_location_message(conversation_id, me, spot, req.live_minutes)
        .await?
        .ok_or_else(|| AppError::NotFound("no such conversation".into()))?;
    send_all(state, &members, &ServerEvent::Message(message.clone()));
    notify_members(state, me, &members, &message, &[]).await;
    Ok(message)
}

/// The sender's own live location, still in a chat they can write in.
async fn mine(
    state: &AppState,
    me: &User,
    message_id: i64,
) -> Result<crate::db::MessageMeta, AppError> {
    let meta = state
        .db
        .message_meta(message_id)
        .await?
        .filter(|m| m.sender_id == me.id && !m.deleted)
        .ok_or_else(|| AppError::NotFound("no such location".into()))?;
    can_write(state, me, meta.conversation_id).await?;
    Ok(meta)
}

pub async fn moved(
    state: &AppState,
    me: &User,
    message_id: i64,
    req: &MoveLocation,
) -> Result<Message, AppError> {
    let spot = place(req.lat_e6, req.lon_e6, req.accuracy_m)?;
    let meta = mine(state, me, message_id).await?;
    let key = format!("location:{message_id}");
    if state.limiter.is_limited(&key, MOVES, MOVES_WINDOW) {
        return Err(AppError::TooManyRequests);
    }
    state.limiter.record(&key);
    if !state.db.move_location(message_id, spot).await? {
        return Err(AppError::Forbidden("live sharing has ended".into()));
    }
    broadcast_update(state, &meta, message_id).await
}

pub async fn stop(state: &AppState, me: &User, message_id: i64) -> Result<Message, AppError> {
    let meta = mine(state, me, message_id).await?;
    state.db.stop_location(message_id).await?;
    broadcast_update(state, &meta, message_id).await
}

// ---------- map tiles ----------

const TILE_TTL: Duration = Duration::from_secs(7 * 24 * 3600);
/// About 20 MB of typical tiles.
const MAX_TILES: usize = 800;

type TileCache = Mutex<HashMap<(u8, u32, u32), (Vec<u8>, Instant)>>;

fn cache() -> &'static TileCache {
    static CACHE: OnceLock<TileCache> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn http() -> &'static reqwest::Client {
    static HTTP: OnceLock<reqwest::Client> = OnceLock::new();
    HTTP.get_or_init(|| {
        reqwest::Client::builder()
            // OpenStreetMap asks every app to name itself.
            .user_agent("Kept/2.5 (+https://kept.marcelinokeyrouz.com)")
            .timeout(Duration::from_secs(10))
            .build()
            .expect("building the tile client")
    })
}

/// One 256-pixel PNG map tile.
pub async fn tile(z: u8, x: u32, y: u32) -> Result<Vec<u8>, AppError> {
    if !(2..=18).contains(&z) || x >= 1 << z || y >= 1 << z {
        return Err(AppError::NotFound("no such tile".into()));
    }
    let key = (z, x, y);
    if let Some((bytes, at)) = cache().lock().unwrap().get(&key)
        && at.elapsed() < TILE_TTL
    {
        return Ok(bytes.clone());
    }
    let url = format!("https://tile.openstreetmap.org/{z}/{x}/{y}.png");
    let response = http()
        .get(&url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| AppError::Unavailable(format!("the map is not available right now ({e})")))?;
    let bytes = response
        .bytes()
        .await
        .map_err(|e| AppError::Unavailable(format!("the map is not available right now ({e})")))?
        .to_vec();
    let mut tiles = cache().lock().unwrap();
    if tiles.len() >= MAX_TILES {
        // Drop the oldest tenth.
        let mut by_age: Vec<_> = tiles.iter().map(|(k, (_, at))| (*at, *k)).collect();
        by_age.sort();
        for (_, k) in by_age.into_iter().take(MAX_TILES / 10) {
            tiles.remove(&k);
        }
    }
    tiles.insert(key, (bytes.clone(), Instant::now()));
    Ok(bytes)
}
