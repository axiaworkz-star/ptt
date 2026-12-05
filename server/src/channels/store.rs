use std::path::PathBuf;
use std::sync::Arc;

use super::{ChannelError, ChannelStore, SqliteStore};

pub fn open_from_env() -> Result<Arc<dyn ChannelStore>, ChannelError> {
    if let Ok(url) = std::env::var("PTT_DATABASE_URL") {
        if !url.trim().is_empty() {
            return open_from_url(&url);
        }
    }
    if let Ok(path) = std::env::var("PTT_DB_PATH") {
        if !path.trim().is_empty() {
            return open_sqlite_path(&path);
        }
    }
    open_sqlite_path("./ptt.db")
}

pub fn open_from_url(url: &str) -> Result<Arc<dyn ChannelStore>, ChannelError> {
    let trimmed = url.trim();
    if let Some(path) = trimmed.strip_prefix("sqlite://") {
        return open_sqlite_path(path);
    }
    if let Some(path) = trimmed.strip_prefix("sqlite:") {
        return open_sqlite_path(path);
    }
    Err(ChannelError::Storage {
        message: format!(
            "unsupported PTT_DATABASE_URL '{trimmed}'; expected sqlite:./data/ptt.db or sqlite::memory:"
        ),
    })
}

pub fn open_sqlite_path(path: &str) -> Result<Arc<dyn ChannelStore>, ChannelError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(ChannelError::Storage {
            message: "sqlite path must not be empty".to_owned(),
        });
    }
    let store = if trimmed == ":memory:" {
        SqliteStore::open_in_memory()?
    } else {
        let path = PathBuf::from(trimmed);
        SqliteStore::open(path)?
    };
    Ok(Arc::new(store))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::channels::ChannelKind;

    fn temp_db_path() -> PathBuf {
        let mut bytes = [0u8; 12];
        getrandom::fill(&mut bytes).expect("entropy");
        let suffix: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        std::env::temp_dir().join(format!("ptt-factory-{}-{suffix}.db", std::process::id()))
    }

    fn cleanup_db(path: &std::path::Path) {
        let text = path.to_string_lossy();
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(format!("{text}-wal"));
        let _ = std::fs::remove_file(format!("{text}-shm"));
    }

    #[tokio::test]
    async fn open_from_url_supports_memory() {
        let store = open_from_url("sqlite::memory:").expect("memory store");
        let (channel, _) = store
            .create("alice", "Factory", ChannelKind::Public)
            .await
            .expect("create");
        assert!(store.get(&channel.id).await.is_some());
    }

    #[tokio::test]
    async fn open_sqlite_path_supports_temp_file() {
        let path = temp_db_path();
        let store = open_sqlite_path(path.to_string_lossy().as_ref()).expect("file store");
        let (channel, _) = store
            .create("alice", "FactoryFile", ChannelKind::Public)
            .await
            .expect("create");
        drop(store);

        let reopened = open_sqlite_path(path.to_string_lossy().as_ref()).expect("reopen");
        assert!(reopened.get(&channel.id).await.is_some());
        drop(reopened);
        cleanup_db(&path);
    }

    #[tokio::test]
    async fn open_from_url_supports_sqlite_url() {
        let path = temp_db_path();
        let url = format!("sqlite://{}", path.to_string_lossy());
        let store = open_from_url(&url).expect("sqlite url");
        let (channel, _) = store
            .create("alice", "FactoryUrl", ChannelKind::Public)
            .await
            .expect("create");
        assert!(store.get(&channel.id).await.is_some());
        drop(store);
        cleanup_db(&path);
    }

    #[test]
    fn open_from_url_rejects_unknown_scheme() {
        let err = match open_from_url("postgres://localhost/ptt") {
            Ok(_) => panic!("must fail"),
            Err(err) => err,
        };
        match err {
            ChannelError::Storage { message } => {
                assert!(message.contains("unsupported PTT_DATABASE_URL"));
            }
            other => panic!("unexpected error: {other:?}"),
        }
    }
}
