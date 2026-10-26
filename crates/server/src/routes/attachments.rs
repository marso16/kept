use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_SECURITY_POLICY, CONTENT_TYPE,
    X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use proto::{Attachment, FileLink, Voice};
use serde::Deserialize;

use crate::AppState;
use crate::attachments::{self, Served};
use crate::auth::AuthUser;
use crate::error::AppError;

#[derive(Deserialize)]
pub struct UploadParams {
    name: Option<String>,
    /// Voice messages: length in milliseconds...
    voice_ms: Option<i32>,
    /// ...and the waveform as comma-separated bar heights (0 to 255).
    waveform: Option<String>,
    /// Videos: "standard" or "hd" re-encodes smaller; absent sends the original.
    quality: Option<String>,
    /// Encrypted on the device (end to end); required.
    encrypted: Option<bool>,
}

/// The file is the raw request body; its name comes in `?name=` and its type
/// in the Content-Type header. Voice messages add `?voice_ms=&waveform=`.
pub async fn upload(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Query(params): Query<UploadParams>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Attachment>), AppError> {
    let mime = headers.get(CONTENT_TYPE).and_then(|v| v.to_str().ok());
    let name = params.name.unwrap_or_default();
    let voice = match params.voice_ms {
        Some(duration_ms) => Some(Voice {
            duration_ms,
            waveform: parse_waveform(params.waveform.as_deref().unwrap_or(""))?,
        }),
        None => None,
    };
    let quality = params
        .quality
        .as_deref()
        .and_then(crate::video::Quality::parse);
    let attachment = attachments::upload(
        &state,
        &auth.user,
        id,
        attachments::UploadInfo {
            name: &name,
            claimed_mime: mime,
            voice,
            quality,
            encrypted: params.encrypted.unwrap_or(false),
        },
        body.to_vec(),
    )
    .await?;
    Ok((StatusCode::CREATED, Json(attachment)))
}

fn parse_waveform(text: &str) -> Result<Vec<u8>, AppError> {
    text.split(',')
        .filter(|s| !s.is_empty())
        .map(|s| s.trim().parse::<u8>())
        .collect::<Result<_, _>>()
        .map_err(|_| AppError::BadRequest("the waveform is not valid".into()))
}

#[derive(Deserialize)]
pub struct LinkParams {
    #[serde(default)]
    thumb: bool,
}

/// A short-lived link for the browser to load the file itself.
pub async fn link(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    Query(params): Query<LinkParams>,
) -> Result<Json<FileLink>, AppError> {
    let url = attachments::link(&state, &auth.user, id, params.thumb).await?;
    Ok(Json(FileLink { url }))
}

#[derive(Deserialize)]
pub struct OpenParams {
    #[serde(default)]
    thumb: bool,
    expires: i64,
    sig: String,
    /// Force a download instead of showing the file.
    #[serde(default)]
    download: bool,
}

/// Opened by the browser from a signed link; no login header needed.
pub async fn open(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Query(params): Query<OpenParams>,
) -> Result<Response, AppError> {
    let served =
        attachments::open_link(&state, id, params.thumb, params.expires, &params.sig).await?;
    Ok(file_response(served, params.download))
}

pub async fn download(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Response, AppError> {
    Ok(file_response(
        attachments::download(&state, &auth.user, id, false).await?,
        false,
    ))
}

pub async fn thumb(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Result<Response, AppError> {
    Ok(file_response(
        attachments::download(&state, &auth.user, id, true).await?,
        false,
    ))
}

/// RFC 5987 encoding, so any file name survives the header.
fn encode_name(name: &str) -> String {
    name.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Streams the file. Only safe image types are shown in the browser; anything
/// else downloads, and the sandbox policy stops a file from running script on
/// this site.
fn file_response(served: Served, force_download: bool) -> Response {
    let inline = served.inline && !force_download;
    let disposition = format!(
        "{}; filename*=UTF-8''{}",
        if inline { "inline" } else { "attachment" },
        encode_name(&served.name)
    );
    let mut response = Body::from_stream(served.stream).into_response();
    let headers = response.headers_mut();
    let mut set = |name, value: String| {
        if let Ok(value) = HeaderValue::from_str(&value) {
            headers.insert(name, value);
        }
    };
    set(CONTENT_TYPE, served.mime);
    set(CONTENT_DISPOSITION, disposition);
    set(CACHE_CONTROL, "private, max-age=300".into());
    set(X_CONTENT_TYPE_OPTIONS, "nosniff".into());
    set(
        CONTENT_SECURITY_POLICY,
        "sandbox; default-src 'none'".into(),
    );
    if let Some(size) = served.size {
        set(CONTENT_LENGTH, size.to_string());
    }
    response
}
