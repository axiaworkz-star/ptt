//! JSON-over-WebSocket wire protocol for the PTT signaling server.
//!
//! Every message is an internally tagged object: the `type` field selects the
//! variant. All other field names are `snake_case`, with the historical
//! exceptions of `channelToken` and `inviteToken` on `join` (kept verbatim for
//! the browser client).

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::channels::ChannelKind;

/// Opaque signaling payload. Only required to be a JSON object; the server
/// never inspects its contents.
pub type Payload = Map<String, Value>;

/// Channel and peer identities are plain strings on the wire. These aliases
/// give the domain code a single vocabulary without changing deserialization
/// of the existing `join`/`joined` messages.
pub type ChannelId = String;
pub type PeerId = String;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    AuthFailed,
    ChannelTokenInvalid,
    PeerTaken,
    NotJoined,
    BadMessage,
    NotMember,
    ChannelNotFound,
    ChannelExists,
    Forbidden,
    NotOwner,
    MediaUnavailable,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    /// Claims a peer identity without joining a channel. Channel management
    /// (list/create/delete) needs an identity but not media membership.
    Hello {
        peer: String,
    },
    Join {
        channel: String,
        peer: String,
        #[serde(rename = "channelToken", default)]
        channel_token: Option<String>,
        #[serde(
            rename = "inviteToken",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        invite_token: Option<String>,
    },
    Signal {
        to: Option<String>,
        payload: Payload,
    },
    Key {
        down: bool,
    },
    Leave,
    ChannelsList,
    ChannelCreate {
        name: String,
        kind: ChannelKind,
        #[serde(default)]
        invite_token: Option<String>,
    },
    ChannelJoin {
        channel: ChannelId,
        #[serde(default)]
        invite_token: Option<String>,
    },
    ChannelLeave {
        channel: ChannelId,
    },
    ChannelDelete {
        channel: ChannelId,
    },
    MediaOffer {
        offer: String,
    },
    MediaIce {
        candidate: String,
    },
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
    Channels {
        channels: Vec<ChannelSummary>,
    },
    ChannelCreated {
        channel: ChannelSummary,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        invite_token: Option<String>,
    },
    ChannelJoined {
        channel: ChannelSummary,
        members: Vec<PeerId>,
    },
    ChannelLeft {
        channel: ChannelId,
    },
    ChannelDeleted {
        channel: ChannelId,
    },
    MediaAnswer {
        answer: String,
    },
    MediaIce {
        candidate: String,
    },
    IceServers {
        servers: Vec<IceServer>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IceServer {
    pub urls: Vec<String>,
    pub username: String,
    pub credential: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChannelSummary {
    pub id: ChannelId,
    pub name: String,
    pub kind: ChannelKind,
    pub owner: PeerId,
    pub member_count: usize,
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
            invite_token: None,
        };
        assert_eq!(
            serde_json::to_value(&msg).expect("serialize"),
            json!({"type": "join", "channel": "ch-1", "peer": "a", "channelToken": "abc"})
        );
    }

    #[test]
    fn client_join_invite_token_wire_shape() {
        let msg = ClientMessage::Join {
            channel: "ch-1".into(),
            peer: "a".into(),
            channel_token: None,
            invite_token: Some("inv".into()),
        };
        let wire = serde_json::to_value(&msg).expect("serialize");
        assert_eq!(wire.get("inviteToken"), Some(&json!("inv")));

        let parsed: ClientMessage = serde_json::from_value(wire).expect("parse");
        assert_eq!(parsed, msg);

        let none = ClientMessage::Join {
            channel: "ch-1".into(),
            peer: "a".into(),
            channel_token: None,
            invite_token: None,
        };
        assert!(serde_json::to_value(&none)
            .expect("serialize")
            .get("inviteToken")
            .is_none());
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

    fn round_trip<T>(value: &T) -> T
    where
        T: Serialize + for<'de> Deserialize<'de>,
    {
        let json = serde_json::to_value(value).expect("serialize");
        serde_json::from_value(json).expect("deserialize")
    }

    #[test]
    fn new_error_codes_round_trip() {
        let codes = [
            ErrorCode::NotMember,
            ErrorCode::ChannelNotFound,
            ErrorCode::ChannelExists,
            ErrorCode::Forbidden,
            ErrorCode::NotOwner,
            ErrorCode::MediaUnavailable,
        ];
        let expected = [
            "not_member",
            "channel_not_found",
            "channel_exists",
            "forbidden",
            "not_owner",
            "media_unavailable",
        ];
        for (code, wire) in codes.iter().zip(expected) {
            assert_eq!(serde_json::to_value(code).expect("serialize"), json!(wire));
            assert_eq!(&round_trip(code), code);
        }
    }

    #[test]
    fn new_client_messages_round_trip() {
        let messages = [
            ClientMessage::ChannelsList,
            ClientMessage::ChannelCreate {
                name: "Ops".into(),
                kind: ChannelKind::Private,
                invite_token: None,
            },
            ClientMessage::ChannelJoin {
                channel: "ch-7".into(),
                invite_token: Some("tok".into()),
            },
            ClientMessage::ChannelLeave {
                channel: "ch-7".into(),
            },
            ClientMessage::ChannelDelete {
                channel: "ch-7".into(),
            },
        ];
        for message in &messages {
            assert_eq!(&round_trip(message), message);
        }
        assert_eq!(
            serde_json::to_value(&ClientMessage::ChannelsList).expect("serialize"),
            json!({"type": "channels_list"})
        );
    }

    #[test]
    fn new_server_messages_round_trip() {
        let summary = ChannelSummary {
            id: "ch-7".into(),
            name: "Ops".into(),
            kind: ChannelKind::Public,
            owner: "alice".into(),
            member_count: 3,
        };
        let messages = [
            ServerMessage::Channels {
                channels: vec![summary.clone()],
            },
            ServerMessage::ChannelCreated {
                channel: summary.clone(),
                invite_token: Some("tok".into()),
            },
            ServerMessage::ChannelJoined {
                channel: summary.clone(),
                members: vec!["alice".into(), "bob".into()],
            },
            ServerMessage::ChannelLeft {
                channel: "ch-7".into(),
            },
            ServerMessage::ChannelDeleted {
                channel: "ch-7".into(),
            },
        ];
        for message in &messages {
            assert_eq!(&round_trip(message), message);
        }
        let public = ServerMessage::ChannelCreated {
            channel: summary.clone(),
            invite_token: None,
        };
        let wire = serde_json::to_value(&public).expect("serialize");
        assert!(wire.get("invite_token").is_none());
        let json = serde_json::to_value(&summary).expect("serialize");
        let text = json.to_string();
        assert!(!text.contains("tok"));
        assert!(!text.contains("invite_hash"));
    }
}
