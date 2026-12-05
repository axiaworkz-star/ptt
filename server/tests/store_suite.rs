use std::path::{Path, PathBuf};

use ptt_server::channels::{ChannelError, ChannelKind, ChannelStore, MemoryStore, SqliteStore};

async fn shared_suite<S: ChannelStore>(store: &S) {
    assert!(!store.was_created("ch-unknown").await);
    assert!(store.get("ch-unknown").await.is_none());
    assert!(store.members("ch-unknown").await.is_empty());
    assert!(!store.is_member("alice", "ch-unknown").await);
    store.leave("alice", "ch-unknown").await;

    let (public, token) = store
        .create("alice", "  Ops Room  ", ChannelKind::Public)
        .await
        .expect("create public");
    assert_eq!(public.name, "Ops Room");
    assert!(token.is_none());
    assert!(public.invite_hash.is_none());
    assert!(store.was_created(&public.id).await);
    assert!(store.is_member("alice", &public.id).await);
    assert_eq!(store.members(&public.id).await, vec!["alice"]);

    assert_eq!(
        store.create("bob", "ops room", ChannelKind::Public).await,
        Err(ChannelError::ChannelExists {
            name: "ops room".into()
        })
    );
    assert_eq!(
        store.create("bob", "   ", ChannelKind::Public).await,
        Err(ChannelError::Forbidden {
            reason: "channel name must be 1..=48 characters".into()
        })
    );

    let (private, token) = store
        .create("alice", "Secret", ChannelKind::Private)
        .await
        .expect("create private");
    let token = token.expect("private channel returns a token");
    let hash = private.invite_hash.expect("private channel stores a hash");
    assert_eq!(token.len(), 43);
    assert!(!token.chars().any(|c| matches!(c, '=' | '+' | '/')));
    assert_ne!(token.as_bytes(), hash.as_slice());
    assert_eq!(
        store.get(&private.id).await.expect("get").invite_hash,
        Some(hash)
    );

    let stranger_view = store.list_visible_to("bob").await;
    assert!(stranger_view.iter().any(|c| c.id == public.id));
    assert!(!stranger_view.iter().any(|c| c.id == private.id));
    let owner_view = store.list_visible_to("alice").await;
    assert!(owner_view.iter().any(|c| c.id == private.id));
    let names: Vec<&str> = owner_view.iter().map(|c| c.name.as_str()).collect();
    let mut expected = names.clone();
    expected.sort_by_key(|name| name.to_lowercase());
    assert_eq!(names, expected);

    let summary = owner_view
        .iter()
        .find(|c| c.id == private.id)
        .expect("private summary");
    let json = serde_json::to_string(summary).expect("serialize summary");
    assert!(!json.contains(&token));
    assert!(!json.contains("invite_hash"));

    let not_member = || ChannelError::NotMember {
        channel: private.id.clone(),
    };
    assert_eq!(store.join("alice", &private.id, None).await, Ok(()));
    assert_eq!(store.join("carol", &private.id, None).await, Err(not_member()));
    assert_eq!(
        store.join("carol", &private.id, Some("wrong")).await,
        Err(not_member())
    );
    assert_eq!(store.join("bob", &private.id, Some(&token)).await, Ok(()));
    assert_eq!(store.join("bob", &private.id, None).await, Ok(()));
    assert!(store
        .list_visible_to("bob")
        .await
        .iter()
        .any(|c| c.id == private.id));
    assert_eq!(store.members(&private.id).await, vec!["alice", "bob"]);

    assert_eq!(store.join("bob", &public.id, None).await, Ok(()));
    assert_eq!(store.join("bob", &public.id, None).await, Ok(()));
    assert_eq!(store.members(&public.id).await, vec!["alice", "bob"]);
    store.leave("bob", &public.id).await;
    store.leave("bob", &public.id).await;
    assert!(!store.is_member("bob", &public.id).await);
    assert_eq!(store.members(&public.id).await, vec!["alice"]);

    assert_eq!(
        store.delete("bob", &public.id).await,
        Err(ChannelError::NotOwner {
            channel: public.id.clone()
        })
    );
    assert_eq!(store.delete("alice", &public.id).await, Ok(()));
    assert!(store.get(&public.id).await.is_none());
    assert!(store.members(&public.id).await.is_empty());
    assert!(store.was_created(&public.id).await);
    assert_eq!(
        store.join("bob", &public.id, None).await,
        Err(ChannelError::ChannelNotFound {
            channel: public.id.clone()
        })
    );
    let (reused, _) = store
        .create("bob", "OPS ROOM", ChannelKind::Public)
        .await
        .expect("name reusable after delete");
    assert_ne!(reused.id, public.id);
}

#[tokio::test]
async fn memory_store_passes_shared_suite() {
    shared_suite(&MemoryStore::new()).await;
}

#[tokio::test]
async fn sqlite_store_passes_shared_suite() {
    shared_suite(&SqliteStore::open_in_memory().expect("open in memory")).await;
}

fn temp_db_path() -> PathBuf {
    let mut bytes = [0u8; 12];
    getrandom::fill(&mut bytes).expect("entropy");
    let suffix: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    std::env::temp_dir().join(format!("ptt-store-{}-{suffix}.db", std::process::id()))
}

fn cleanup_db(path: &Path) {
    let text = path.to_string_lossy();
    let _ = std::fs::remove_file(path);
    let _ = std::fs::remove_file(format!("{text}-wal"));
    let _ = std::fs::remove_file(format!("{text}-shm"));
}

#[tokio::test]
async fn sqlite_store_persists_across_reopen() {
    let path = temp_db_path();
    let (channel_id, token) = {
        let store = SqliteStore::open(&path).expect("open");
        let (channel, token) = store
            .create("alice", "Persisted", ChannelKind::Private)
            .await
            .expect("create private");
        let token = token.expect("token");
        assert_eq!(store.join("bob", &channel.id, Some(&token)).await, Ok(()));
        (channel.id, token)
    };

    {
        let store = SqliteStore::open(&path).expect("reopen");
        let channel = store.get(&channel_id).await.expect("channel survived reopen");
        assert_eq!(channel.name, "Persisted");
        assert!(channel.invite_hash.is_some());
        assert!(store.was_created(&channel_id).await);
        assert_eq!(store.members(&channel_id).await, vec!["alice", "bob"]);
        assert_eq!(store.join("alice", &channel_id, None).await, Ok(()));
        assert_eq!(store.join("bob", &channel_id, None).await, Ok(()));
        assert_eq!(store.join("carol", &channel_id, Some(&token)).await, Ok(()));
        assert_eq!(
            store.join("dave", &channel_id, Some("wrong")).await,
            Err(ChannelError::NotMember {
                channel: channel_id.clone()
            })
        );
        assert!(store
            .list_visible_to("carol")
            .await
            .iter()
            .any(|c| c.id == channel_id));
        assert!(!store
            .list_visible_to("dave")
            .await
            .iter()
            .any(|c| c.id == channel_id));
        assert_eq!(store.delete("alice", &channel_id).await, Ok(()));
        assert!(store.was_created(&channel_id).await);
    }

    cleanup_db(&path);
}
