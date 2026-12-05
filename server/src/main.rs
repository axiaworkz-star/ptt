#![deny(unsafe_code)]

use tokio::net::TcpListener;
use tracing::info;

use ptt_server::auth::AuthConfig;
use ptt_server::sfu::{session, MediaConfig};
use ptt_server::turn::TurnConfig;
use ptt_server::{app, AppState};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let addr = std::env::var("PTT_SERVER_ADDR").unwrap_or_else(|_| "127.0.0.1:8443".to_string());
    let auth = AuthConfig::from_env();

    let store = tokio::task::spawn_blocking(ptt_server::channels::open_from_env)
        .await
        .map_err(|e| anyhow::anyhow!("channel store init failed: {e}"))??;
    let mut state = AppState::new(auth).with_channels(store);
    let sfu = session::start(MediaConfig::from_env()?, state.registry.clone()).await?;
    state.metrics = sfu.metrics();
    state.sfu = Some(sfu);
    state.turn = TurnConfig::from_env();

    let listener = TcpListener::bind(&addr).await?;
    info!("PTT server listening on {addr}");
    axum::serve(listener, app(state)).await?;
    Ok(())
}
