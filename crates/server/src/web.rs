use axum::http::{StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};

macro_rules! assets {
    ($($path:literal),* $(,)?) => {
        &[$(($path, include_str!(concat!("../web/", $path)))),*]
    };
}

const ASSETS: &[(&str, &str)] = assets![
    "index.html",
    "css/base.css",
    "css/auth.css",
    "css/layout.css",
    "css/chat.css",
    "css/modal.css",
    "css/responsive.css",
    "js/main.js",
    "js/util.js",
    "js/state.js",
    "js/api.js",
    "js/auth.js",
    "js/sidebar.js",
    "js/chat.js",
    "js/composer.js",
    "js/picker.js",
    "js/socket.js",
];

pub async fn serve(uri: Uri) -> Response {
    let path = match uri.path().trim_start_matches('/') {
        "" => "index.html",
        p => p,
    };
    let Some((_, body)) = ASSETS.iter().find(|(p, _)| *p == path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let content_type = match path.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        _ => "application/octet-stream",
    };
    (
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        *body,
    )
        .into_response()
}
