use anyhow::Context;
use server::push::{self, Push};
use server::storage::Storage;
use server::{AppState, db::Db, maintenance, router};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt::init();
    dotenvy::dotenv().ok();

    // `server gen-vapid` prints a new key for push notifications and exits.
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        ["gen-vapid"] => {
            println!("VAPID_PRIVATE_KEY={}", push::generate_key());
            return Ok(());
        }
        // Database backups (see deploy/backup.sh and the Makefile).
        ["backup-upload", file] => return server::backup::upload(file).await,
        ["backup-list"] => return server::backup::list().await,
        ["backup-download", name, dest] => return server::backup::download(name, dest).await,
        _ => {}
    }

    // Only nginx (on this machine) talks to the server; it handles HTTPS for
    // HOST. Listening on localhost keeps the plain-HTTP port off the internet.
    let port = std::env::var("PORT").context("PORT must be set (e.g. in .env)")?;
    let bind = format!("127.0.0.1:{port}");

    let database_url =
        std::env::var("DATABASE_URL").context("DATABASE_URL must be set (e.g. in .env)")?;

    let db = Db::connect(&database_url)
        .await
        .context("connecting to the database")?;
    let storage = Storage::from_env().context("attachment storage (R2_* in .env)")?;
    if storage.is_some() {
        tracing::info!("attachments enabled");
    } else {
        tracing::warn!("no R2_* settings: attachments are switched off");
    }
    let push = Push::from_env().context("push notifications (VAPID_* in .env)")?;
    if push.is_some() {
        tracing::info!("push notifications enabled");
    } else {
        tracing::warn!("no VAPID_PRIVATE_KEY: push notifications are switched off");
    }
    // Comma-separated usernames who can review reports.
    let admins = std::env::var("ADMIN_USERS")
        .unwrap_or_default()
        .split(',')
        .map(|name| name.trim().to_lowercase())
        .filter(|name| !name.is_empty())
        .collect::<std::collections::HashSet<_>>();
    if admins.is_empty() {
        tracing::warn!("no ADMIN_USERS: nobody can review reports");
    }
    let ice = server::calls::IceConfig::from_env();
    if ice.has_turn() {
        tracing::info!("voice calls: STUN and TURN configured");
    } else {
        tracing::warn!(
            "voice calls: no TURN_URLS/TURN_SECRET, so calls on strict networks may not connect"
        );
    }
    let state = AppState::new(db, storage, push, admins).with_ice(ice);
    maintenance::spawn(state.clone());

    let listener = tokio::net::TcpListener::bind(&bind).await?;
    tracing::info!("listening on {bind}");
    axum::serve(listener, router(state)).await?;
    Ok(())
}
