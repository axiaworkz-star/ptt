# End-to-end harnesses

Black-box checks that drive the real server binary and a real Chromium through
the built frontend. They are dev-only and expect everything on loopback.

| File | Proves |
|---|---|
| `signaling-e2e.mjs` | WebSocket signaling: auth, join/leave, floor keys, channel CRUD, private-channel denial (20 checks) |
| `browser-e2e.mjs` | Two tabs: WS signaling -> server relay -> WebRTC -> `Connected` UI (9 checks) |
| `sfu-e2e.mjs` | In-process SFU: RTP egress, PT/SSRC/mid binding, floor gating, no RTP after release (30 checks) |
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
npm run dev -- --host 127.0.0.1 --port 5179
```

Then:

```sh
npm run signaling   # server only
npm run browser     # server + dev server
npm run sfu         # server + dev server
```

Env knobs: `APP_URL` (default `http://127.0.0.1:5179`), `PTT_TOKEN`,
`PTT_CHANNEL_TOKEN`, `DIAG=1` (dump per-tab stats).

## Notes

- `sfu-e2e.mjs` asserts RTP delivery, not audible playback. Hosts without an
  audio endpoint can legitimately report `totalSamplesReceived: 0` while still
  receiving packets; `loopback.mjs` shows the same behavior for plain
  peer-to-peer audio, which is why the assertions are packet-level.
- Every harness exits non-zero when any check fails.
