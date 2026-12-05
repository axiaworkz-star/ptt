# ADR 0003 — Channel voice messages (deferred)

- Status: proposed
- Date: 2026-12-04
- Scope: post-Phase 5 (Polish); intentionally **not** implemented yet

## Context

The product is a push-to-talk walkie-talkie: audio is live, ephemeral, and relayed by the
SFU only while at least one listener is in the channel. That breaks the core promise in one
case the reference app handles well: press PTT when nobody is listening and the transmission
is simply lost.

The desired behaviour: if the sender holds PTT with no live listener in the channel, record
up to 20 seconds, then post it to the channel as a **voice message**. Members who were
offline, or who were not in the channel at that moment, can play it later. If at least one
other member is live in the channel, the press stays a normal real-time transmission and
nothing is stored.

Constraints that shape the design:

- Media planes are already separate: signaling is JSON over `/ws`, media is DTLS-SRTP through
  the in-process str0m SFU. Voice messages must not ride the SFU and must not block PTT.
- The server is a single `ptt-server` binary with no database and no object store yet.
- Desktop (Tauri) and mobile (Capacitor) share the same webview, so one `MediaRecorder`
  implementation covers all three targets; native capture is not required for v1.
- Every new surface must keep `cargo clippy -D warnings`, `npm run lint`, and the E2E
  harnesses green, and must validate all inbound data (Zod client-side, serde server-side).

## Decision

Add a per-channel **voice-message inbox** with HTTP upload/download, keeping the existing
signaling protocol untouched except for inbox notifications.

### Trigger and capture

1. PTT press while the local media room reports **no other participant** starts a local
   recording instead of a media publish. A visible 20 s countdown runs.
2. The sender can cancel during the hold (release before a 1 s minimum discards the clip).
3. On release, the client stops the recorder and uploads the blob.
4. If another participant joins mid-hold, the recording continues to the cap; real-time
   media starts on the next press. Simpler than renegotiating mid-press.

Encoding: `MediaRecorder` with `audio/webm;codecs=opus` (Chromium/WebView2) and the AAC/MP4
fallback Safari/WebKit produces. Server stores the blob as opaque bytes plus the MIME type.

### Server

New axum routes under the same auth token as signaling:

| Route | Purpose |
|---|---|
| `POST /voice/{channel_id}` | Upload one clip (`application/octet-stream`, `X-Audio-Mime`, max 1 MiB) |
| `GET /voice/{channel_id}` | List messages: id, sender peer, duration, created_at, played |
| `GET /voice/{channel_id}/{message_id}` | Download the blob |
| `POST /voice/{channel_id}/{message_id}/played` | Mark played for the caller |

- Authorization: caller must be a member of the channel (same membership check as
  `ChannelJoin`); a deleted channel deletes its inbox.
- Storage: `PTT_VOICE_DIR` (defaults to a temp dir) holds `<channel>/<message>.bin` plus a
  small JSON index; metadata is in memory and snapshotted on write. SQLite is the obvious
  upgrade if inboxes outgrow memory (see Open questions).
- Retention: a janitor task deletes clips older than **48 h** and clips marked played by
  every current member. Retention is configuration, not a client concern.
- Limits: 20 s duration enforced server-side by size + client-declared duration; reject
  `> 1 MiB`; rate-limit uploads per peer (e.g. 6/min) to bound abuse.

### Client

- New model `VoiceMessage` (Zod) in `src/models/`; inbox state in the channels store, not
  Zustand-duplicated.
- ViewModel owns recorder lifecycle, the cancellable countdown, upload retry, and
  played-marking; components stay presentational.
- Channel list shows an unread badge per channel; the channel panel lists clips with
  play/pause and a duration; playback marks played on first `timeupdate`.
- Offline uploads queue in memory (and IndexedDB on web/Tauri) and retry on reconnect.

## Consequences

- New persistent surface: disk usage bounded by retention (80 KB per 20 s at 32 kbps,
  ~1.4 GB per channel per day at worst); the janitor makes this predictable.
- Voice messages are **not** end-to-end encrypted at rest in v1. They are encrypted in
  transit (TLS/WSS) and access-controlled by channel membership. At-rest encryption or
  client-side keys are a follow-up, and must be decided before any cloud deployment.
- Signaling protocol gains only an inbox-changed notification; no binary over `/ws`.
- Tests: axum authz/limit/retention tests, a Vitest recorder state machine test with a
  mocked `MediaRecorder`, and an E2E clip that records with a synthetic tone and asserts
  upload + playback metadata (no audio fidelity assertion — the harness cannot decode audio).
- Estimated effort: 2–3 days including tests and the retention janitor.

## Alternatives considered

- **Buffer the last N seconds through the SFU and replay on join.** Rejected: the SFU is a
  forwarder, not a recorder; buffering per talker multiplies memory and still loses clips
  when nobody is connected.
- **Binary frames over the existing `/ws`.** Rejected: head-of-line blocking with signaling,
  no resumable download, no cache headers, and it complicates the protocol tests.
- **Object storage (S3/R2) from day one.** Rejected for now: a single-node server with a
  local directory is enough for the current scale; the storage trait can be swapped later.
- **Push notifications to offline members.** Out of scope; requires APNs/FCM and a device
  registry. Inbox badge on next open is the v1 answer.

## Open questions

1. Retention default: 48 h vs play-once-and-expire. Leaning 48 h; play-once deletes before
   a second device can hear it.
2. Per-user played state vs per-device. Per-user (peer id) is simpler; multi-device users
   would see a clip as played on the second device.
3. Whether the recorder should start on a *live* press too, storing only if the room stayed
   empty for the whole hold. Cleaner semantics, more state; defer until the simple rule is
   in use.
4. SQLite (`sqlx`) vs the JSON snapshot. Choose when inboxes become large enough to matter.
