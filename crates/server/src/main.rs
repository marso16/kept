use anyhow::Context;
use server::{AppState, db::Db, router};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt::init();
    dotenvy::dotenv().ok();

    // HOST is the public address clients connect to. It is not assigned to this
    // machine's network interface (the cloud NATs it), so listen on all interfaces.
    let port = std::env::var("PORT").context("PORT must be set (e.g. in .env)")?;
    let bind = format!("0.0.0.0:{port}");

    let database_url =
        std::env::var("DATABASE_URL").context("DATABASE_URL must be set (e.g. in .env)")?;

    let db = Db::connect(&database_url)
        .await
        .context("connecting to the database")?;
    let listener = tokio::net::TcpListener::bind(&bind).await?;
    tracing::info!("listening on {bind}");
    axum::serve(listener, router(AppState::new(db))).await?;
    Ok(())
}
