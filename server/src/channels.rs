//! Channel domain: public/private channels with server-authoritative membership.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::protocol::{ChannelId, ChannelSummary, ErrorCode, PeerId};

mod sqlite;

pub use sqlite::SqliteStore;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChannelKind {
    Public,
    Private,
}

#[derive(Clone, PartialEq, Eq)]
pub struct Channel {
    pub id: ChannelId,
    pub name: String,
    pub kind: ChannelKind,
    pub owner: PeerId,
    pub invite_hash: Option<[u8; 32]>,
    pub created_at_ms: u64,
}

impl fmt::Debug for Channel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Channel")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("kind", &self.kind)
            .field("owner", &self.owner)
            .field(
                "invite_hash",
                &self.invite_hash.as_ref().map(|_| "<redacted>"),
            )
            .field("created_at_ms", &self.created_at_ms)
            .finish()
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ChannelError {
    #[error("not a member of channel {channel}")]
    NotMember { channel: ChannelId },
    #[error("channel {channel} not found")]
    ChannelNotFound { channel: ChannelId },
    #[error("channel {name} already exists")]
    ChannelExists { name: String },
    #[error("forbidden: {reason}")]
    Forbidden { reason: String },
    #[error("only the owner may modify channel {channel}")]
    NotOwner { channel: ChannelId },
    #[error("media unavailable")]
    MediaUnavailable,
    #[error("storage error: {message}")]
    Storage { message: String },
}

impl ChannelError {
    /// Client-facing text. Storage failures are masked: the variants carry SQL
    /// and backend detail that must not cross the wire.
    pub fn public_message(&self) -> String {
        match self {
            ChannelError::Storage { .. } => "temporary storage failure".to_owned(),
            other => other.to_string(),
        }
    }
}

impl From<&ChannelError> for ErrorCode {
    fn from(error: &ChannelError) -> Self {
        match error {
            ChannelError::NotMember { .. } => Self::NotMember,
            ChannelError::ChannelNotFound { .. } => Self::ChannelNotFound,
            ChannelError::ChannelExists { .. } => Self::ChannelExists,
            ChannelError::Forbidden { .. } => Self::Forbidden,
            ChannelError::NotOwner { .. } => Self::NotOwner,
            ChannelError::MediaUnavailable => Self::MediaUnavailable,
            ChannelError::Storage { .. } => Self::Forbidden,
        }
    }
}

pub trait ChannelStore: Send + Sync + 'static {
    fn create(
        &self,
        owner: &str,
        name: &str,
        kind: ChannelKind,
    ) -> Result<(Channel, Option<String>), ChannelError>;
    fn get(&self, id: &str) -> Option<Channel>;
    fn list_visible_to(&self, peer: &str) -> Vec<ChannelSummary>;
    fn delete(&self, peer: &str, id: &str) -> Result<(), ChannelError>;
    fn join(&self, peer: &str, id: &str, invite: Option<&str>) -> Result<(), ChannelError>;
    fn leave(&self, peer: &str, id: &str);
    fn is_member(&self, peer: &str, id: &str) -> bool;
    fn members(&self, id: &str) -> Vec<PeerId>;
    /// True once an id has been used, including ids whose channel was deleted.
    /// The WS handler uses this to distinguish legacy ad-hoc channels from
    /// channels that were explicitly created and later removed.
    fn was_created(&self, id: &str) -> bool;
}

#[derive(Debug, Default)]
struct Inner {
    channels: HashMap<ChannelId, Channel>,
    members: HashMap<ChannelId, HashSet<PeerId>>,
    names: HashMap<String, ChannelId>,
    deleted: HashSet<ChannelId>,
}

#[derive(Debug, Default)]
pub struct MemoryStore {
    inner: RwLock<Inner>,
}

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn read(&self) -> RwLockReadGuard<'_, Inner> {
        self.inner
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn write(&self) -> RwLockWriteGuard<'_, Inner> {
        self.inner
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

}

impl ChannelStore for MemoryStore {
    fn create(
        &self,
        owner: &str,
        name: &str,
        kind: ChannelKind,
    ) -> Result<(Channel, Option<String>), ChannelError> {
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
            name,
            kind,
            owner: owner.to_owned(),
            invite_hash,
            created_at_ms: now_ms(),
        };

        let mut inner = self.write();
        let key = channel.name.to_lowercase();
        if inner.names.contains_key(&key) {
            return Err(ChannelError::ChannelExists {
                name: channel.name.clone(),
            });
        }
        inner.names.insert(key, channel.id.to_owned());
        inner
            .members
            .entry(channel.id.to_owned())
            .or_default()
            .insert(owner.to_owned());
        inner
            .channels
            .insert(channel.id.to_owned(), channel.clone());
        Ok((channel, invite_token))
    }

    fn get(&self, id: &str) -> Option<Channel> {
        self.read().channels.get(id).cloned()
    }

    fn list_visible_to(&self, peer: &str) -> Vec<ChannelSummary> {
        let inner = self.read();
        let mut summaries: Vec<ChannelSummary> = inner
            .channels
            .values()
            .filter(|channel| {
                channel.kind == ChannelKind::Public
                    || channel.owner == peer
                    || inner
                        .members
                        .get(&channel.id)
                        .is_some_and(|members| members.contains(peer))
            })
            .map(|channel| ChannelSummary {
                id: channel.id.to_owned(),
                name: channel.name.clone(),
                kind: channel.kind,
                owner: channel.owner.clone(),
                member_count: inner.members.get(&channel.id).map_or(0, HashSet::len),
            })
            .collect();
        sort_summaries(&mut summaries);
        summaries
    }

    fn delete(&self, peer: &str, id: &str) -> Result<(), ChannelError> {
        let mut inner = self.write();
        let channel =
            inner
                .channels
                .get(id)
                .cloned()
                .ok_or_else(|| ChannelError::ChannelNotFound {
                    channel: id.to_owned(),
                })?;
        if channel.owner != peer {
            return Err(ChannelError::NotOwner {
                channel: id.to_owned(),
            });
        }
        inner.channels.remove(id);
        inner.members.remove(id);
        inner.names.remove(&channel.name.to_lowercase());
        inner.deleted.insert(id.to_owned());
        Ok(())
    }

    fn join(&self, peer: &str, id: &str, invite: Option<&str>) -> Result<(), ChannelError> {
        let mut inner = self.write();
        let channel =
            inner
                .channels
                .get(id)
                .cloned()
                .ok_or_else(|| ChannelError::ChannelNotFound {
                    channel: id.to_owned(),
                })?;
        if channel.kind == ChannelKind::Private {
            let expected = channel.invite_hash.ok_or_else(|| ChannelError::NotMember {
                channel: id.to_owned(),
            })?;
            let presented = invite.ok_or_else(|| ChannelError::NotMember {
                channel: id.to_owned(),
            })?;
            if hash_token(presented.as_bytes()) != expected {
                return Err(ChannelError::NotMember {
                    channel: id.to_owned(),
                });
            }
        }
        inner
            .members
            .entry(id.to_owned())
            .or_default()
            .insert(peer.to_owned());
        Ok(())
    }

    fn leave(&self, peer: &str, id: &str) {
        let mut inner = self.write();
        if let Some(members) = inner.members.get_mut(id) {
            members.remove(peer);
        }
    }

    fn is_member(&self, peer: &str, id: &str) -> bool {
        self.read()
            .members
            .get(id)
            .is_some_and(|members| members.contains(peer))
    }

    fn members(&self, id: &str) -> Vec<PeerId> {
        let mut members: Vec<PeerId> = self
            .read()
            .members
            .get(id)
            .map(|members| members.iter().cloned().collect())
            .unwrap_or_default();
        members.sort();
        members
    }

    fn was_created(&self, id: &str) -> bool {
        let inner = self.read();
        inner.channels.contains_key(id) || inner.deleted.contains(id)
    }
}

pub(crate) fn normalize_name(name: &str) -> Result<String, ChannelError> {
    let trimmed = name.trim();
    if (1..=48).contains(&trimmed.chars().count()) {
        Ok(trimmed.to_owned())
    } else {
        Err(ChannelError::Forbidden {
            reason: "channel name must be 1..=48 characters".into(),
        })
    }
}

pub(crate) fn hash_token(token: &[u8]) -> [u8; 32] {
    let digest = Sha256::digest(token);
    let mut hash = [0u8; 32];
    hash.copy_from_slice(&digest);
    hash
}

/// Generate a shareable invite token and the hash persisted in the store.
pub(crate) fn new_invite_token() -> Result<(String, [u8; 32]), ChannelError> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| ChannelError::Forbidden {
        reason: "invite token entropy unavailable".into(),
    })?;
    let token = URL_SAFE_NO_PAD.encode(bytes);
    Ok((token.clone(), hash_token(token.as_bytes())))
}

pub(crate) fn new_channel_id() -> Result<String, ChannelError> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(|_| ChannelError::Forbidden {
        reason: "channel id entropy unavailable".into(),
    })?;
    Ok(format!("ch-{}", URL_SAFE_NO_PAD.encode(bytes)))
}

pub(crate) fn sort_summaries(summaries: &mut [ChannelSummary]) {
    summaries.sort_by(|left, right| {
        left.name
            .to_lowercase()
            .cmp(&right.name.to_lowercase())
            .then_with(|| left.id.cmp(&right.id))
    });
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u128::from(u64::MAX)) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn name_is_trimmed_and_unique_case_insensitively() {
        let store = MemoryStore::new();
        let (channel, _) = store
            .create("alice", "  Ops Room  ", ChannelKind::Public)
            .expect("create");
        assert_eq!(channel.name, "Ops Room");

        assert_eq!(
            store.create("bob", "ops room", ChannelKind::Public),
            Err(ChannelError::ChannelExists {
                name: "ops room".into()
            })
        );
        assert_eq!(
            store.create("bob", "   ", ChannelKind::Public),
            Err(ChannelError::Forbidden {
                reason: "channel name must be 1..=48 characters".into()
            })
        );
    }

    #[test]
    fn invite_token_is_hashed_deterministically() {
        let store = MemoryStore::new();
        let (channel, token) = store
            .create("alice", "Secret", ChannelKind::Private)
            .expect("create");
        let token = token.expect("private channel has a token");
        let hash = channel.invite_hash.expect("private channel has a hash");

        assert_eq!(token.len(), 43);
        assert!(!token.chars().any(|c| matches!(c, '=' | '+' | '/')));
        assert_ne!(token.as_bytes(), hash.as_slice());
        assert_eq!(hash_token(token.as_bytes()), hash);
        assert_eq!(store.get(&channel.id).expect("get").invite_hash, Some(hash));

        assert_eq!(
            store.join("bob", &channel.id, Some("wrong")),
            Err(ChannelError::NotMember {
                channel: channel.id.to_owned()
            })
        );
        assert_eq!(store.join("bob", &channel.id, Some(&token)), Ok(()));
    }

    #[test]
    fn membership_is_idempotent() {
        let store = MemoryStore::new();
        let (channel, _) = store
            .create("alice", "Lobby", ChannelKind::Public)
            .expect("create");

        assert!(store.is_member("alice", &channel.id));
        assert_eq!(store.join("bob", &channel.id, None), Ok(()));
        assert_eq!(store.join("bob", &channel.id, None), Ok(()));
        assert_eq!(store.members(&channel.id), vec!["alice", "bob"]);

        store.leave("bob", &channel.id);
        store.leave("bob", &channel.id);
        assert!(!store.is_member("bob", &channel.id));
        assert_eq!(store.members(&channel.id), vec!["alice"]);
    }
}
