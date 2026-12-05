//! SQLite-backed channel store with the same semantics as `MemoryStore`.

use std::fmt;
use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use rusqlite::types::Type;
use rusqlite::{params, Connection, OptionalExtension, Row};
use tokio::sync::Mutex;

use super::{
    hash_token, new_channel_id, new_invite_token, normalize_name, now_ms, sort_summaries, Channel,
    ChannelError, ChannelKind, ChannelStore,
};
use crate::protocol::{ChannelSummary, PeerId};

const CHANNEL_COLUMNS: &str = "id, name, kind, owner, invite_hash, created_at_ms";

#[derive(Debug)]
pub struct SqliteStore {
    conn: Arc<Mutex<Connection>>,
}

impl SqliteStore {
    /// Open (or create) a file-backed store with WAL journaling enabled.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, ChannelError> {
        let conn = Connection::open(path).map_err(storage_error)?;
        Self::initialize(conn, true)
    }

    pub fn open_in_memory() -> Result<Self, ChannelError> {
        let conn = Connection::open_in_memory().map_err(storage_error)?;
        Self::initialize(conn, false)
    }

    fn initialize(mut conn: Connection, wal: bool) -> Result<Self, ChannelError> {
        if wal {
            conn.pragma_update(None, "journal_mode", "WAL")
                .map_err(storage_error)?;
        }
        conn.pragma_update(None, "foreign_keys", "ON")
            .map_err(storage_error)?;
        super::migrate::apply_sqlite(&mut conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    async fn run<T, F>(&self, f: F) -> Result<T, ChannelError>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T, ChannelError> + Send + 'static,
    {
        let mut guard = Arc::clone(&self.conn).lock_owned().await;
        match tokio::task::spawn_blocking(move || f(&mut guard)).await {
            Ok(result) => result,
            Err(err) => Err(ChannelError::Storage {
                message: format!("sqlite task failed: {err}"),
            }),
        }
    }
}

#[async_trait]
impl ChannelStore for SqliteStore {
    async fn create(
        &self,
        owner: &str,
        name: &str,
        kind: ChannelKind,
    ) -> Result<(Channel, Option<String>), ChannelError> {
        let owner = owner.to_owned();
        let name = normalize_name(name)?;
        let (invite_hash, invite_token) = match kind {
            ChannelKind::Public => (None, None),
            ChannelKind::Private => {
                let (token, hash) = new_invite_token()?;
                (Some(hash), Some(token))
            }
        };
        let channel = Channel {
            id: new_channel_id()?,
            name: name.clone(),
            kind,
            owner: owner.clone(),
            invite_hash,
            created_at_ms: now_ms(),
        };

        self.run(move |conn| {
            let tx = conn.transaction()?;
            let inserted = tx.execute(
                "INSERT INTO channels (id, name, name_key, kind, owner, invite_hash, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(name_key) DO NOTHING",
                params![
                    channel.id,
                    channel.name,
                    channel.name.to_lowercase(),
                    kind_str(channel.kind),
                    channel.owner,
                    channel.invite_hash.as_ref().map(|hash| hash.as_slice()),
                    i64::try_from(channel.created_at_ms).unwrap_or(i64::MAX),
                ],
            )?;
            if inserted == 0 {
                return Err(ChannelError::ChannelExists { name });
            }
            tx.execute(
                "INSERT INTO seen_channels (id) VALUES (?1)",
                params![channel.id],
            )?;
            tx.execute(
                "INSERT INTO memberships (channel_id, peer_id) VALUES (?1, ?2)",
                params![channel.id, owner],
            )?;
            tx.commit()?;
            Ok((channel, invite_token))
        })
        .await
    }

    async fn get(&self, id: &str) -> Option<Channel> {
        let id = id.to_owned();
        match self
            .run(move |conn| {
                conn.query_row(
                    &format!("SELECT {CHANNEL_COLUMNS} FROM channels WHERE id = ?1"),
                    params![id],
                    channel_from_row,
                )
                .optional()
                .map_err(ChannelError::from)
            })
            .await
        {
            Ok(channel) => channel,
            Err(err) => {
                tracing::warn!(%err, "failed to read channel");
                None
            }
        }
    }

    async fn list_visible_to(&self, peer: &str) -> Vec<ChannelSummary> {
        let peer = peer.to_owned();
        match self
            .run(move |conn| {
                let mut stmt = conn.prepare(
                    "SELECT c.id AS id, c.name AS name, c.kind AS kind, c.owner AS owner,
                            (SELECT COUNT(*) FROM memberships m WHERE m.channel_id = c.id) AS member_count
                     FROM channels c
                     WHERE c.kind = 'public'
                        OR c.owner = ?1
                        OR EXISTS (SELECT 1 FROM memberships m
                                   WHERE m.channel_id = c.id AND m.peer_id = ?1)",
                )?;
                let mut rows = stmt.query(params![peer])?;
                let mut summaries = Vec::new();
                loop {
                    match rows.next() {
                        Ok(Some(row)) => match summary_from_row(row) {
                            Ok(summary) => summaries.push(summary),
                            Err(err) => {
                                tracing::warn!(%err, "skipping unreadable channel row");
                            }
                        },
                        Ok(None) => break,
                        Err(err) => {
                            tracing::warn!(%err, "failed to read channel row");
                            break;
                        }
                    }
                }
                sort_summaries(&mut summaries);
                Ok(summaries)
            })
            .await
        {
            Ok(summaries) => summaries,
            Err(err) => {
                tracing::warn!(%err, "failed to list channels");
                Vec::new()
            }
        }
    }

    async fn delete(&self, peer: &str, id: &str) -> Result<(), ChannelError> {
        let peer = peer.to_owned();
        let id = id.to_owned();
        self.run(move |conn| {
            let tx = conn.transaction()?;
            let owner: Option<String> = tx
                .query_row(
                    "SELECT owner FROM channels WHERE id = ?1",
                    params![id],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(owner) = owner else {
                return Err(ChannelError::ChannelNotFound {
                    channel: id.clone(),
                });
            };
            if owner != peer {
                return Err(ChannelError::NotOwner {
                    channel: id.clone(),
                });
            }
            tx.execute("DELETE FROM channels WHERE id = ?1", params![id])?;
            tx.execute(
                "INSERT INTO seen_channels (id) VALUES (?1)
                 ON CONFLICT(id) DO NOTHING",
                params![id],
            )?;
            tx.commit()?;
            Ok(())
        })
        .await
    }

    async fn join(&self, peer: &str, id: &str, invite: Option<&str>) -> Result<(), ChannelError> {
        let peer = peer.to_owned();
        let id = id.to_owned();
        let invite = invite.map(str::to_owned);
        self.run(move |conn| {
            let tx = conn.transaction()?;
            let channel: Channel = tx
                .query_row(
                    &format!("SELECT {CHANNEL_COLUMNS} FROM channels WHERE id = ?1"),
                    params![id],
                    channel_from_row,
                )
                .optional()?
                .ok_or_else(|| ChannelError::ChannelNotFound {
                    channel: id.clone(),
                })?;
            let already_member: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM memberships WHERE channel_id = ?1 AND peer_id = ?2)",
                params![id, peer],
                |row| row.get(0),
            )?;
            if !already_member && channel.kind == ChannelKind::Private {
                let expected = channel.invite_hash.ok_or_else(|| ChannelError::NotMember {
                    channel: id.clone(),
                })?;
                let presented = invite.as_deref().ok_or_else(|| ChannelError::NotMember {
                    channel: id.clone(),
                })?;
                if hash_token(presented.as_bytes()) != expected {
                    return Err(ChannelError::NotMember {
                        channel: id.clone(),
                    });
                }
            }
            tx.execute(
                "INSERT INTO memberships (channel_id, peer_id) VALUES (?1, ?2)
                 ON CONFLICT(channel_id, peer_id) DO NOTHING",
                params![id, peer],
            )?;
            tx.commit()?;
            Ok(())
        })
        .await
    }

    async fn leave(&self, peer: &str, id: &str) {
        let peer = peer.to_owned();
        let id = id.to_owned();
        if let Err(err) = self
            .run(move |conn| {
                conn.execute(
                    "DELETE FROM memberships WHERE channel_id = ?1 AND peer_id = ?2",
                    params![id, peer],
                )?;
                Ok(())
            })
            .await
        {
            tracing::warn!(%err, "failed to remove membership");
        }
    }

    async fn is_member(&self, peer: &str, id: &str) -> bool {
        let peer = peer.to_owned();
        let id = id.to_owned();
        match self
            .run(move |conn| {
                conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM memberships WHERE channel_id = ?1 AND peer_id = ?2)",
                    params![id, peer],
                    |row| row.get::<_, bool>(0),
                )
                .optional()
                .map_err(ChannelError::from)
            })
            .await
        {
            Ok(value) => value.unwrap_or(false),
            Err(err) => {
                tracing::warn!(%err, "failed to check membership");
                false
            }
        }
    }

    async fn members(&self, id: &str) -> Vec<PeerId> {
        let id = id.to_owned();
        match self
            .run(move |conn| {
                let mut stmt = conn.prepare(
                    "SELECT peer_id FROM memberships WHERE channel_id = ?1 ORDER BY peer_id",
                )?;
                let mut rows = stmt.query(params![id])?;
                let mut members = Vec::new();
                loop {
                    match rows.next() {
                        Ok(Some(row)) => match row.get::<_, PeerId>(0) {
                            Ok(peer) => members.push(peer),
                            Err(err) => tracing::warn!(%err, "skipping unreadable member row"),
                        },
                        Ok(None) => break,
                        Err(err) => {
                            tracing::warn!(%err, "failed to read member row");
                            break;
                        }
                    }
                }
                Ok(members)
            })
            .await
        {
            Ok(members) => members,
            Err(err) => {
                tracing::warn!(%err, "failed to list members");
                Vec::new()
            }
        }
    }

    async fn was_created(&self, id: &str) -> bool {
        let id = id.to_owned();
        match self
            .run(move |conn| {
                conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM channels WHERE id = ?1)
                        OR EXISTS(SELECT 1 FROM seen_channels WHERE id = ?1)",
                    params![id],
                    |row| row.get::<_, bool>(0),
                )
                .optional()
                .map_err(ChannelError::from)
            })
            .await
        {
            Ok(value) => value.unwrap_or(false),
            Err(err) => {
                tracing::warn!(%err, "failed to check channel history");
                false
            }
        }
    }
}

impl From<rusqlite::Error> for ChannelError {
    fn from(err: rusqlite::Error) -> Self {
        storage_error(err)
    }
}

fn storage_error(err: impl fmt::Display) -> ChannelError {
    ChannelError::Storage {
        message: err.to_string(),
    }
}

fn kind_str(kind: ChannelKind) -> &'static str {
    match kind {
        ChannelKind::Public => "public",
        ChannelKind::Private => "private",
    }
}

fn conversion_error(row: &Row<'_>, column: &str, kind: Type, message: &str) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        row.as_ref().column_index(column).unwrap_or(0),
        kind,
        Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            message.to_owned(),
        )),
    )
}

fn kind_from_row(row: &Row<'_>, column: &str) -> Result<ChannelKind, rusqlite::Error> {
    let value: String = row.get(column)?;
    match value.as_str() {
        "public" => Ok(ChannelKind::Public),
        "private" => Ok(ChannelKind::Private),
        other => Err(conversion_error(
            row,
            column,
            Type::Text,
            &format!("unknown channel kind: {other}"),
        )),
    }
}

fn channel_from_row(row: &Row<'_>) -> Result<Channel, rusqlite::Error> {
    let hash: Option<Vec<u8>> = row.get("invite_hash")?;
    let invite_hash = hash
        .map(|bytes| {
            let array: [u8; 32] = bytes.try_into().map_err(|_| {
                conversion_error(
                    row,
                    "invite_hash",
                    Type::Blob,
                    "invite hash must be 32 bytes",
                )
            })?;
            Ok::<_, rusqlite::Error>(array)
        })
        .transpose()?;
    let created_at_ms: i64 = row.get("created_at_ms")?;
    Ok(Channel {
        id: row.get("id")?,
        name: row.get("name")?,
        kind: kind_from_row(row, "kind")?,
        owner: row.get("owner")?,
        invite_hash,
        created_at_ms: u64::try_from(created_at_ms).unwrap_or(0),
    })
}

fn summary_from_row(row: &Row<'_>) -> Result<ChannelSummary, ChannelError> {
    let member_count: i64 = row.get("member_count")?;
    Ok(ChannelSummary {
        id: row.get("id")?,
        name: row.get("name")?,
        kind: kind_from_row(row, "kind")?,
        owner: row.get("owner")?,
        member_count: usize::try_from(member_count).unwrap_or(0),
    })
}
