//! Serves the React app from frontend/dist, embedded into the binary at build
//! time (in debug builds it is read from disk, so `npm run build` is enough).

use axum::http::{StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use rust_embed::RustEmbed;

#[derive(RustEmbed)]
#[folder = "../../frontend/dist"]
#[allow_missing = true]
struct Assets;

pub async fn serve(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    if path.starts_with("api/") || path == "ws" {
        return StatusCode::NOT_FOUND.into_response();
    }
    if let Some(response) = asset(path) {
        return response;
    }
    // Paths like /add/<code> belong to the app; a missing file stays a 404.
    let looks_like_file = path
        .rsplit('/')
        .next()
        .is_some_and(|last| last.contains('.'));
    if looks_like_file {
        return StatusCode::NOT_FOUND.into_response();
    }
    asset("index.html").unwrap_or_else(|| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "The web app is not built yet. Run `npm install && npm run build` in frontend/.",
        )
            .into_response()
    })
}

fn asset(path: &str) -> Option<Response> {
    let path = if path.is_empty() { "index.html" } else { path };
    let file = Assets::get(path)?;
    // Vite puts a content hash in every file name under assets/, so they never change.
    let cache = if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    Some(
        (
            [
                (header::CONTENT_TYPE, file.metadata.mimetype().to_owned()),
                (header::CACHE_CONTROL, cache.to_owned()),
            ],
            file.data,
        )
            .into_response(),
    )
}

/// Files published next to the app, such as the Android app and its version,
/// from the `downloads/` folder (read at request time, so publishing a new
/// app needs no rebuild). Only plain file names, nothing in subfolders.
pub async fn download(axum::extract::Path(name): axum::extract::Path<String>) -> Response {
    let plain = !name.starts_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'));
    let mime = match name.rsplit('.').next() {
        Some("apk") => "application/vnd.android.package-archive",
        Some("json") => "application/json",
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    if !plain {
        return StatusCode::NOT_FOUND.into_response();
    }
    match tokio::fs::read(std::path::Path::new("downloads").join(&name)).await {
        Ok(bytes) => (
            [
                (header::CONTENT_TYPE, mime),
                // Always ask again, so a new version shows up at once.
                (header::CACHE_CONTROL, "no-cache"),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}
