//! JSON-over-WebSocket wire protocol for the PTT signaling server.
//!
//! Every message is an internally tagged object: the `type` field selects the
//! variant. All other field names are `snake_case`, with the single historical
//! exception of `channelToken` on `join` (kept verbatim for the browser client).

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Opaque signaling payload. Only required to be a JSON object; the server
/// never inspects its contents.
pub type Payload = Map<String, Value>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    AuthFailed,
    ChannelTokenInvalid,
    PeerTaken,
    NotJoined,
    BadMessage,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    Join {
        channel: String,
        peer: String,
        #[serde(rename = "channelToken", default)]
        channel_token: Option<String>,
    },
    Signal {
        to: Option<String>,
        payload: Payload,
    },
    Key {
        down: bool,
    },
    Leave,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    Joined {
        channel: String,
        peer: String,
        peers: Vec<String>,
    },
    PeerJoined {
        peer: String,
    },
    PeerLeft {
        peer: String,
    },
    Signal {
        from: String,
        payload: Payload,
    },
    Key {
        peer: String,
        down: bool,
    },
    Error {
        code: ErrorCode,
        message: String,
    },
}

impl ServerMessage {
    pub fn error(code: ErrorCode, message: impl Into<String>) -> Self {
        Self::Error {
            code,
            message: message.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn client_join_wire_shape() {
        let msg = ClientMessage::Join {
            channel: "ch-1".into(),
            peer: "a".into(),
            channel_token: Some("abc".into()),
        };
        assert_eq!(
            serde_json::to_value(&msg).expect("serialize"),
            json!({"type": "join", "channel": "ch-1", "peer": "a", "channelToken": "abc"})
        );
    }

    #[test]
    fn client_signal_accepts_null_target_and_object_payload() {
        let msg: ClientMessage = serde_json::from_value(json!({
            "type": "signal",
            "to": null,
            "payload": {"type": "offer", "sdp": "v=0"}
        }))
        .expect("parse");
        match msg {
            ClientMessage::Signal { to, payload } => {
                assert_eq!(to, None);
                assert_eq!(payload.get("type"), Some(&Value::from("offer")));
                assert_eq!(payload.get("sdp"), Some(&Value::from("v=0")));
            }
            other => panic!("unexpected message: {other:?}"),
        }
    }

    #[test]
    fn client_signal_rejects_non_object_payload() {
        let result = serde_json::from_value::<ClientMessage>(json!({
            "type": "signal", "to": null, "payload": [1, 2, 3]
        }));
        assert!(result.is_err());
    }

    #[test]
    fn server_messages_use_exact_wire_shapes() {
        let joined = ServerMessage::Joined {
            channel: "ch-1".into(),
            peer: "a".into(),
            peers: vec!["b".into()],
        };
        assert_eq!(
            serde_json::to_value(&joined).expect("serialize"),
            json!({"type": "joined", "channel": "ch-1", "peer": "a", "peers": ["b"]})
        );

        let error = ServerMessage::error(ErrorCode::ChannelTokenInvalid, "bad token");
        assert_eq!(
            serde_json::to_value(&error).expect("serialize"),
            json!({"type": "error", "code": "channel_token_invalid", "message": "bad token"})
        );
    }
}
