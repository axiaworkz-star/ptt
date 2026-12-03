//! Environment-driven authentication configuration for the signaling server.
//!
//! Two independent gates:
//! * `PTT_SIGNAL_TOKEN` — required `?token=` on the WebSocket upgrade.
//! * `PTT_CHANNEL_TOKENS` — `ch-1=abc,ch-2=def` per-channel join tokens.
//!
//! Absent configuration means open/dev mode for that gate.

use std::collections::HashMap;
use thiserror::Error;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AuthConfig {
    pub signal_token: Option<String>,
    pub channel_tokens: HashMap<String, String>,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum AuthError {
    #[error("server token is required")]
    MissingSignalToken,
    #[error("server token mismatch")]
    SignalTokenMismatch,
    #[error("channel token mismatch for channel {channel}")]
    ChannelTokenMismatch { channel: String },
}

impl AuthConfig {
    pub fn from_env() -> Self {
        Self {
            signal_token: std::env::var("PTT_SIGNAL_TOKEN")
                .ok()
                .filter(|token| !token.is_empty()),
            channel_tokens: std::env::var("PTT_CHANNEL_TOKENS")
                .map(|raw| Self::parse_channel_tokens(&raw))
                .unwrap_or_default(),
        }
    }

    /// Parse `ch-1=abc,ch-2=def`. Malformed entries are logged and skipped so a
    /// single bad entry cannot take the whole server down.
    pub fn parse_channel_tokens(raw: &str) -> HashMap<String, String> {
        raw.split(',')
            .filter_map(|entry| {
                let (channel, token) = entry.trim().split_once('=')?;
                let (channel, token) = (channel.trim(), token.trim());
                if channel.is_empty() || token.is_empty() {
                    tracing::warn!(entry, "ignoring malformed channel token entry");
                    return None;
                }
                Some((channel.to_owned(), token.to_owned()))
            })
            .collect()
    }

    pub fn verify_signal_token(&self, token: Option<&str>) -> Result<(), AuthError> {
        match (&self.signal_token, token) {
            (None, _) => Ok(()),
            (Some(_), None) => Err(AuthError::MissingSignalToken),
            (Some(expected), Some(actual)) if expected == actual => Ok(()),
            (Some(_), Some(_)) => Err(AuthError::SignalTokenMismatch),
        }
    }

    pub fn verify_channel_token(
        &self,
        channel: &str,
        token: Option<&str>,
    ) -> Result<(), AuthError> {
        match self.channel_tokens.get(channel) {
            None => Ok(()),
            Some(expected) if token == Some(expected.as_str()) => Ok(()),
            Some(_) => Err(AuthError::ChannelTokenMismatch {
                channel: channel.to_owned(),
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_token_match_and_mismatch() {
        let config = AuthConfig {
            signal_token: Some("secret".into()),
            ..AuthConfig::default()
        };
        assert_eq!(config.verify_signal_token(Some("secret")), Ok(()));
        assert_eq!(
            config.verify_signal_token(Some("wrong")),
            Err(AuthError::SignalTokenMismatch)
        );
        assert_eq!(
            config.verify_signal_token(None),
            Err(AuthError::MissingSignalToken)
        );
    }

    #[test]
    fn channel_token_match_and_mismatch() {
        let config = AuthConfig {
            channel_tokens: HashMap::from([
                ("ch-1".to_owned(), "abc".to_owned()),
                ("ch-2".to_owned(), "def".to_owned()),
            ]),
            ..AuthConfig::default()
        };
        assert_eq!(config.verify_channel_token("ch-1", Some("abc")), Ok(()));
        assert_eq!(
            config.verify_channel_token("ch-1", Some("def")),
            Err(AuthError::ChannelTokenMismatch {
                channel: "ch-1".into()
            })
        );
        assert_eq!(
            config.verify_channel_token("ch-1", None),
            Err(AuthError::ChannelTokenMismatch {
                channel: "ch-1".into()
            })
        );
    }

    #[test]
    fn open_mode_allows_everything() {
        let config = AuthConfig::default();
        assert_eq!(config.verify_signal_token(None), Ok(()));
        assert_eq!(config.verify_signal_token(Some("anything")), Ok(()));
        assert_eq!(config.verify_channel_token("ch-1", None), Ok(()));
        assert_eq!(
            config.verify_channel_token("ch-1", Some("anything")),
            Ok(())
        );
    }

    #[test]
    fn parses_channel_token_env_format() {
        let parsed = AuthConfig::parse_channel_tokens("ch-1=abc, ch-2=def, broken, =x, ch-3=");
        assert_eq!(parsed.get("ch-1").map(String::as_str), Some("abc"));
        assert_eq!(parsed.get("ch-2").map(String::as_str), Some("def"));
        assert_eq!(parsed.len(), 2);
    }
}
