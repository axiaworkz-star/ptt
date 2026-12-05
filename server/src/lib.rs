#![deny(unsafe_code)]

//! PTT signaling server library — shared by the binary and integration tests.

pub mod auth;
pub mod channels;
pub mod metrics;
pub mod protocol;
pub mod registry;
pub mod sfu;
pub mod turn;
pub mod ws;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::extract::State;
use axum::http::header;
use axum::response::{IntoResponse, Response};
use axum::{routing::get, Router};
use tokio::sync::Mutex;

use crate::auth::AuthConfig;
use crate::channels::{ChannelStore, MemoryStore};
use crate::metrics::Metrics;
use crate::registry::Registry;
use crate::sfu::session::SfuHandle;
use crate::turn::TurnConfig;

#[derive(Clone)]
pub struct AppState {
    pub registry: Arc<Mutex<Registry>>,
    pub auth: AuthConfig,
    pub connected: Arc<AtomicUsize>,
    pub channels: Arc<dyn ChannelStore>,
    pub sfu: Option<SfuHandle>,
    pub turn: Option<TurnConfig>,
    pub metrics: Arc<Metrics>,
}

impl AppState {
    pub fn new(auth: AuthConfig) -> Self {
        Self {
            registry: Arc::new(Mutex::new(Registry::default())),
            auth,
            connected: Arc::new(AtomicUsize::new(0)),
            channels: Arc::new(MemoryStore::new()),
            sfu: None,
            turn: None,
            metrics: Arc::new(Metrics::default()),
        }
    }

    pub fn with_channels(mut self, channels: Arc<dyn ChannelStore>) -> Self {
        self.channels = channels;
        self
    }

    pub fn with_sfu(mut self, sfu: SfuHandle) -> Self {
        self.sfu = Some(sfu);
        self
    }

    pub fn with_turn(mut self, turn: TurnConfig) -> Self {
        self.turn = Some(turn);
        self
    }
}

/// axum 0.8: `Router<S>` is a router *missing* state `S`; `with_state`
/// completes it into `Router<()>`, which is what `axum::serve` accepts.
pub fn app(state: AppState) -> Router<()> {
    Router::new()
        .route("/health", get(ws::health))
        .route("/ws", get(ws::connect))
        .route("/metrics", get(metrics_endpoint))
        .with_state(state)
}

async fn metrics_endpoint(State(state): State<AppState>) -> Response {
    let peers = state.connected.load(Ordering::SeqCst);
    let channels = state.registry.lock().await.active_channels();
    state.metrics.set_gauges(peers, channels);

    let mut response = state.metrics.render().into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("text/plain; version=0.0.4; charset=utf-8"),
    );
    response
}
