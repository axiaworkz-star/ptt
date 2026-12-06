# End-to-end harnesses

Black-box checks that drive the real server binary and a real Chromium through
the built frontend. They are dev-only and expect everything on loopback.

| File | Proves |
|---|---|
| `signaling-e2e.mjs` | WebSocket signaling: auth, join/leave, floor keys, channel CRUD, private-channel denial (20 checks) |
| `browser-e2e.mjs` | Two tabs: WS signaling -> server relay -> WebRTC -> `Connected` UI (9 checks) |
| `sfu-e2e.mjs` | In-process SFU: RTP egress, PT/SSRC/mid binding, floor gating, no RTP after release (30 checks) |
| `turn-e2e.mjs` | Forced relay: two tabs over coturn (`iceTransportPolicy: 'relay'`), relay candidate pair, RTP forwarded |
| `sfu-probe.mjs` | Ad-hoc RTP capture for debugging a stuck receiver |
| `loopback.mjs` | Ground truth for this host: fake-mic level, AudioContext state, loopback decode |

## Prerequisites

```sh
npm install                 # installs playwright-core
npx playwright install chromium
```

`PTT_CHROME` overrides the Chromium executable when it is not the Playwright
default (Windows path with spaces is fine).

## Running

Start the server (release build for the SFU harness):

```sh
cd server
$env:PTT_SIGNAL_TOKEN='dev-token'; $env:PTT_CHANNEL_TOKENS='ch-1=abc';
$env:PTT_SERVER_ADDR='127.0.0.1:8443'; $env:PTT_MEDIA_ADDR='127.0.0.1:0'
cargo run --release
```

Start the frontend dev server for the browser/SFU harnesses:

```sh
cd frontend
$env:VITE_PTT_SERVER_URL='ws://127.0.0.1:8443/ws'
$env:VITE_PTT_TOKEN='dev-token'; $env:VITE_PTT_CHANNEL_TOKEN='abc'
npm run dev
```

Then:

```sh
npm run signaling   # server only
npm run browser     # server + dev server
npm run sfu         # server + dev server
npm run turn        # server + dev server + coturn (see below)
```

Env knobs: `APP_URL` (default `http://127.0.0.1:5173`), `PTT_TOKEN`,
`PTT_CHANNEL_TOKEN`, `DIAG=1` (dump per-tab stats).

## Forced relay (TURN) E2E

`turn-e2e.mjs` verifies the Phase 3 NAT + TURN exit criterion: both tabs are
forced to `iceTransportPolicy: 'relay'`, connect through coturn, the selected
ICE candidate pair is a `relay` candidate, and the SFU forwards RTP over it.

Start coturn locally (see [`infra/coturn/README.md`](../../infra/coturn/README.md)):

```sh
cd infra/coturn
export PTT_TURN_SECRET=dev-turn-secret
docker compose up -d
```

Docker Desktop for Windows does not support `network_mode: host`; run coturn on
a Linux host, Linux CI, or a Linux VM. For a WSL2-native coturn runbook, see
[`infra/coturn/README.md#windows-without-docker-desktop-wsl2-native-coturn`](../../infra/coturn/README.md#windows-without-docker-desktop-wsl2-native-coturn).

Start the server with the **same** secret and a loopback TURN URL:

```sh
cd server
$env:PTT_SIGNAL_TOKEN='dev-token'; $env:PTT_CHANNEL_TOKENS='ch-1=abc'
$env:PTT_SERVER_ADDR='127.0.0.1:8443'; $env:PTT_MEDIA_ADDR='127.0.0.1:0'
$env:PTT_TURN_SECRET='dev-turn-secret'
$env:PTT_TURN_URLS='turn:127.0.0.1:3478?transport=udp'
cargo run --release
```

Start the frontend dev server. `VITE_PTT_FORCE_RELAY=1` makes relay the default;
the harness also appends `?ice=relay`, so either path is exercised:

```sh
cd frontend
$env:VITE_PTT_SERVER_URL='ws://127.0.0.1:8443/ws'
$env:VITE_PTT_TOKEN='dev-token'; $env:VITE_PTT_CHANNEL_TOKEN='abc'
$env:VITE_PTT_FORCE_RELAY='1'
npm run dev
```

Then from `scripts/e2e`:

```sh
npm run turn
```

Env knobs: `APP_URL`, `PTT_HTTP_URL` (default `http://127.0.0.1:8443`),
`PTT_WS_URL`, `PTT_CHANNEL_ID`, `PTT_CHANNEL_TOKEN`, `PTT_CHROME`.

The harness fails with a diagnostic block when:

- the server advertises no `turn:`/`turns:` ICE URLs (wrong/missing
  `PTT_TURN_SECRET` or `PTT_TURN_URLS`);
- the tabs never reach `Connected` (TURN unreachable or REST auth rejected);
- the selected candidate pair is not a relay (relay was not forced);
- `ptt_rtp_packets_forwarded_total` does not increase (no RTP over the relay).

## Notes

- `sfu-e2e.mjs` asserts RTP delivery, not audible playback. Hosts without an
  audio endpoint can legitimately report `totalSamplesReceived: 0` while still
  receiving packets; `loopback.mjs` shows the same behavior for plain
  peer-to-peer audio, which is why the assertions are packet-level.
- Every harness exits non-zero when any check fails.
