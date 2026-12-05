CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('public','private')),
    owner TEXT NOT NULL,
    invite_hash BYTEA,
    created_at_ms BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS memberships (
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    peer_id TEXT NOT NULL,
    PRIMARY KEY (channel_id, peer_id)
);
CREATE INDEX IF NOT EXISTS memberships_peer_idx ON memberships(peer_id);
CREATE TABLE IF NOT EXISTS seen_channels (
    id TEXT PRIMARY KEY
);
