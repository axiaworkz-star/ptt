# ADR 0004 — Async channel-store persistence

- Status: accepted
- Date: 2026-12-05
- Scope: Phase 3 (Channels + SFU Relay)

## Context

Phase 3 introduces server-authoritative channels: public channels, private channels with
invite tokens, and per-channel membership. These records must survive a process restart.
Today the in-memory `MemoryStore` in `server/src/channels.rs` holds them in `RwLock` maps and
`AppState.channels` is a concrete `Arc<MemoryStore>` (`server/src/lib.rs`), so every restart
wipes every channel, membership, and invite hash.

Two constraints shape the change:

- The WebSocket handlers in `server/src/ws.rs` are async. They already `.await` other state,
  and they call the channel store inline while serving `/ws`. A synchronous store that blocks
  on disk I/O would stall the tokio worker under load.
- SQLite is the near-term backend: single node, one process, no external service. Postgres is
  a plausible future step when horizontal scale or shared state arrives, but nothing requires
  it now.

The goal is a durable store that keeps the same domain semantics as `MemoryStore`, keeps the
async handlers non-blocking, and leaves a clean seam for Postgres. See `PLAN.md` (Phase 3:
Channels + SFU Relay) and `AGENTS.md` (Rust rules: clippy, no unsafe, typed errors) for the
project constraints this decision must honor.

## Decision

### Async `ChannelStore` trait

`ChannelStore` becomes an async trait using the `async-trait` crate. `MemoryStore` and
`SqliteStore` both implement it, so the WS layer talks to one trait and tests can still use the
memory backend. The method set is unchanged in meaning (`create`, `get`, `list_visible_to`,
`delete`, `join`, `leave`, `is_member`, `members`, `was_created`); only the signatures gain
`async`. `MemoryStore` stays synchronous internally and simply returns immediately.

### `AppState` injection

`AppState.channels` becomes `Arc<dyn ChannelStore>`. `AppState::new` stays memory-backed so
existing tests and fixtures keep working unchanged. A new builder, `AppState::with_channels`,
injects a specific backend; the binary uses it to install `SqliteStore` at startup. No handler
construction changes beyond passing the trait object.

### SQLite adapter and blocking discipline

`SqliteStore` wraps `rusqlite::Connection` in `Arc<tokio::sync::Mutex<Connection>>`. `rusqlite`
is synchronous and not `Send`-across-await friendly, so every query goes through:

1. Cloning the `Arc`, then `lock_owned()` to take an owned mutex guard on the shared connection.
2. Running the blocking body inside `tokio::task::spawn_blocking`.

This keeps disk work off the async worker and holds no guard across an `.await`. The blocking
body never awaits; the async wrapper awaits only the join handle. One connection serializes all
writes, which is the correct trade-off for a single-node SQLite deployment.

### Runtime selection

The backend is selected at startup from the environment:

- `PTT_DATABASE_URL` (preferred), for example `sqlite:./ptt.db`.
- Falls back to `PTT_DB_PATH` when the URL form is absent.
- Defaults to `./ptt.db` when neither is set.
- `:memory:` is explicit opt-in (in-memory SQLite, no durability), used for tests and ephemeral
  runs.
- An invalid URL fails fast at startup with a clear error, rather than silently degrading to
  memory.

### Versioned migrations

Schema changes live as numbered SQL files under `server/migrations/sqlite/` and, for the future
backend, `server/migrations/postgres/`. A small `schema_migrations` runner applies pending files
in order and records applied versions in a `schema_migrations` table. Migrations are plain SQL
executed through `rusqlite`; no `sqlx` dependency is added now.

The SQLite schema is three tables: `channels` (id, name, `name_key` unique, kind, owner,
`invite_hash` blob, `created_at_ms`), `memberships` (channel id, peer id, composite primary key,
cascade delete), and `seen_channels` (ids of channels ever created, including deleted ones, to
preserve `was_created`). WAL journaling and `foreign_keys = ON` are set on open.

### Postgres seam

`server/migrations/postgres/0001_init.sql` is committed as the future twin of the SQLite
initial migration, with the same logical schema using `BYTEA` for the invite hash and `BIGINT`
for the millisecond timestamp. It is a reference artifact only. There is no Postgres
implementation, adapter, feature flag, or stub code today. Adding it later means a feature-gated
adapter behind the same `ChannelStore` trait.

## Consequences

- Store tests convert to `#[tokio::test]`; every WS store call is `.await`ed. The `MemoryStore`
  path remains instant, so test latency is unchanged in practice.
- One serialized SQLite writer connection. Reads and writes queue behind the same mutex, which
  is fine for single-node scale and avoids `SQLITE_BUSY` handling. If read pressure grows, a
  read-only connection pool is a localized follow-up.
- WAL plus foreign keys give crash-safe writes and enforced membership integrity on delete.
- The channel store is not on the media hot path. The SFU forwards RTP independently; only
  control-plane joins/creates touch SQLite.
- Data survives restart: a created private channel and its invite token remain usable after a
  bounce, which is the acceptance test for the persistence work.
- Postgres later is a feature-gated adapter, not a rewrite, because the trait and the injection
  point already exist.

## Alternatives considered

- **Keep the sync trait and wrap calls in `block_in_place`.** Rejected: `block_in_place` panics
  on the current-thread test runtime and still blocks a worker thread. It hides the problem
  instead of solving it.
- **Add `sqlx` immediately.** Rejected: heavier dependency and compile cost, an async DB stack,
  and no benefit for SQLite at this scale. `rusqlite` with `spawn_blocking` is simpler and
  already a dependency.
- **An async-SQLite wrapper crate.** Rejected: extra dependency, smaller ecosystem, and less
  mature than the explicit `spawn_blocking` pattern used here.
- **Stay memory-only.** Rejected: data loss on every restart is unacceptable for channels,
  memberships, and invite hashes.

## Migration and rollout

The work lands in four slices:

1. Async trait plus `AppState::with_channels` injection; `MemoryStore` adapts, tests move to
   `#[tokio::test]`.
2. Versioned migrations with the `schema_migrations` runner and the SQLite schema.
3. Backend factory and startup wiring from `PTT_DATABASE_URL` / `PTT_DB_PATH`, plus a restart
   test that creates a private channel, restarts, and rejoins with the invite token.
4. This ADR plus the Postgres migration twin, documenting the seam without implementing it.

Acceptance: a created private channel and its invite token survive a process restart.

## Security notes

- Only `invite_hash` (SHA-256 of the token) is stored, never the raw invite token. The token is
  returned once at creation and never persisted.
- No secrets are added to `server/.env.example`; the database URL/path is non-secret
  configuration.
- Database file permissions are deployment-owned. The server does not chmod the file; operators
  are responsible for restricting access on disk.
- Storage errors are masked on the wire (`ChannelError::Storage`), so SQL detail and backend
  paths do not leak to clients.

## References

- `PLAN.md` (Phase 3: Channels + SFU Relay)
- `AGENTS.md` (Rust rules, testing, security)
- `docs/adr/0002-str0m-sfu.md`
- `docs/adr/0003-voice-messages.md`
- `server/src/channels.rs`, `server/src/channels/sqlite.rs`, `server/src/lib.rs`,
  `server/src/ws.rs`, `server/Cargo.toml`
