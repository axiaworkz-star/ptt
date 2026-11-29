#![deny(unsafe_code)]

mod ws;

use axum::{routing::get, Router};
use tokio::net::TcpListener;
use tracing::info;

#[derive(Clone)]
pub struct AppState {
    pub connected_clients: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}

impl Default for AppState {
    fn default() -> Self {
        AppState {
            connected_clients: std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }
    }
}

// axum 0.8: `Router<S>` is a router *missing* state `S`; `with_state` completes it
// into `Router<()>`, which is the only form `axum::serve` accepts.
pub fn app() -> Router<()> {
    let state = AppState::default();
    Router::new()
        .route("/health", get(ws::health))
        .route("/ws", get(ws::connect))
        .with_state(state)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info".into()),
        )
        .init();

    let addr = std::env::var("PTT_SERVER_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:8443".to_string());

    let listener = TcpListener::bind(&addr).await?;
    info!("PTT server listening on {addr}");
    axum::serve(listener, app()).await?;
    Ok(())
}
