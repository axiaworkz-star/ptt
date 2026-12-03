#![deny(unsafe_code)]

//! PTT signaling server library — shared by the binary and integration tests.

pub mod auth;
pub mod channels;
pub mod protocol;
pub mod registry;
pub mod turn;
pub mod ws;

use std::sync::atomic::AtomicUsize;
use std::sync::Arc;

use axum::{routing::get, Router};
use tokio::sync::Mutex;

use crate::auth::AuthConfig;
use crate::channels::MemoryStore;
use crate::registry::Registry;
use crate::turn::TurnConfig;

#[derive(Clone)]
pub struct AppState {
    pub registry: Arc<Mutex<Registry>>,
    pub auth: AuthConfig,
    pub connected: Arc<AtomicUsize>,
    pub channels: Arc<MemoryStore>,
    pub turn: Option<TurnConfig>,
}

impl AppState {
    pub fn new(auth: AuthConfig) -> Self {
        Self {
            registry: Arc::new(Mutex::new(Registry::default())),
            auth,
            connected: Arc::new(AtomicUsize::new(0)),
            channels: Arc::new(MemoryStore::new()),
            turn: None,
        }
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
        .with_state(state)
}
