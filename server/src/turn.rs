//! TURN REST API credential minting for coturn's `use-auth-secret` mode.

use std::env;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use sha1::Sha1;
use thiserror::Error;

type HmacSha1 = Hmac<Sha1>;

const DEFAULT_TTL_SECS: i64 = 3600;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnConfig {
    pub secret: String,
    pub urls: Vec<String>,
    pub ttl_secs: i64,
}

impl TurnConfig {
    /// `None` means TURN is disabled; missing or malformed values never panic.
    pub fn from_env() -> Option<Self> {
        let secret = env::var("PTT_TURN_SECRET").ok()?;
        if secret.is_empty() {
            return None;
        }
        let urls = env::var("PTT_TURN_URLS")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .map(str::to_owned)
            .collect();
        let ttl_secs = env::var("PTT_TURN_TTL_SECS")
            .ok()
            .and_then(|value| value.parse::<i64>().ok())
            .unwrap_or(DEFAULT_TTL_SECS);
        Some(Self {
            secret,
            urls,
            ttl_secs,
        })
    }

    pub fn mint_now(&self, id: Option<&str>) -> Result<TurnCredentials, TurnError> {
        mint(self, now_unix(), id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnCredentials {
    pub username: String,
    pub password: String,
    pub urls: Vec<String>,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum TurnError {
    #[error("TURN secret must not be empty")]
    EmptySecret,
    #[error("TURN TTL must be positive")]
    InvalidTtl,
    #[error("TURN expiry overflows the Unix timestamp range")]
    ExpiryOverflow,
}

/// `username = "<expiry>[:<id>]"`, `password = base64(HMAC-SHA1(secret, username))`.
pub fn mint(
    config: &TurnConfig,
    now_unix: u64,
    id: Option<&str>,
) -> Result<TurnCredentials, TurnError> {
    if config.secret.is_empty() {
        return Err(TurnError::EmptySecret);
    }
    if config.ttl_secs <= 0 {
        return Err(TurnError::InvalidTtl);
    }
    let ttl = u64::try_from(config.ttl_secs).map_err(|_| TurnError::InvalidTtl)?;
    let expiry = now_unix.checked_add(ttl).ok_or(TurnError::ExpiryOverflow)?;
    let username = match id {
        Some(id) => format!("{expiry}:{id}"),
        None => expiry.to_string(),
    };

    let mut mac =
        HmacSha1::new_from_slice(config.secret.as_bytes()).map_err(|_| TurnError::EmptySecret)?;
    mac.update(username.as_bytes());
    let password = STANDARD.encode(mac.finalize().into_bytes());

    Ok(TurnCredentials {
        username,
        password,
        urls: config.urls.clone(),
    })
}

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn config(ttl_secs: i64) -> TurnConfig {
        TurnConfig {
            secret: "north".into(),
            urls: vec!["turn:127.0.0.1:3478?transport=udp".into()],
            ttl_secs,
        }
    }

    #[test]
    fn coturn_test_vector_without_id() {
        // Expected values computed independently with PowerShell HMACSHA1 and Python hmac.
        let creds = mint(&config(3600), 1_550_800_000 - 3600, None).expect("mint");
        assert_eq!(creds.username, "1550800000");
        assert_eq!(creds.password, "svSJQrdLELeuOwS8XdBenxkyRGc=");
        assert_eq!(creds.urls, vec!["turn:127.0.0.1:3478?transport=udp"]);
    }

    #[test]
    fn coturn_test_vector_with_id_suffix() {
        let creds = mint(&config(3600), 1_550_800_000 - 3600, Some("alice")).expect("mint");
        assert_eq!(creds.username, "1550800000:alice");
        assert_eq!(creds.password, "qWnhtcU+lzCNX7qhsTAJybTz2wY=");
    }

    #[test]
    fn non_positive_ttl_is_rejected() {
        assert_eq!(
            mint(&config(0), 1_550_800_000, None),
            Err(TurnError::InvalidTtl)
        );
        assert_eq!(
            mint(&config(-1), 1_550_800_000, None),
            Err(TurnError::InvalidTtl)
        );
    }

    #[test]
    fn expiry_overflow_is_rejected() {
        assert_eq!(
            mint(&config(3600), u64::MAX, None),
            Err(TurnError::ExpiryOverflow)
        );
    }

    #[test]
    fn from_env_disables_turn_without_secret() {
        static ENV_LOCK: Mutex<()> = Mutex::new(());
        let _guard = ENV_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let keys = ["PTT_TURN_SECRET", "PTT_TURN_URLS", "PTT_TURN_TTL_SECS"];
        let saved: Vec<(&str, Option<String>)> = keys
            .iter()
            .map(|key| (*key, env::var(key).ok()))
            .collect();

        env::remove_var("PTT_TURN_SECRET");
        assert!(TurnConfig::from_env().is_none());

        env::set_var("PTT_TURN_SECRET", "north");
        env::set_var(
            "PTT_TURN_URLS",
            "turn:a:3478?transport=udp, turn:b:3478?transport=udp",
        );
        env::set_var("PTT_TURN_TTL_SECS", "7200");
        let config = TurnConfig::from_env().expect("config");
        assert_eq!(config.secret, "north");
        assert_eq!(
            config.urls,
            vec!["turn:a:3478?transport=udp", "turn:b:3478?transport=udp"]
        );
        assert_eq!(config.ttl_secs, 7200);

        env::set_var("PTT_TURN_TTL_SECS", "bogus");
        assert_eq!(TurnConfig::from_env().expect("config").ttl_secs, 3600);

        for (key, value) in saved {
            match value {
                Some(value) => env::set_var(key, value),
                None => env::remove_var(key),
            }
        }
    }
}
