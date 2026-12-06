# coturn (TURN relay)

Coturn provides the TURN relay that satisfies the Phase 3 "NAT + TURN"
exit criterion: two peers that cannot reach each other directly still connect
when both are forced to relay.

The Rust server (`server/src/turn.rs`) mints time-limited TURN REST credentials
from `PTT_TURN_SECRET`. coturn validates those credentials with
`use-auth-secret` plus `--static-auth-secret`.

## Files

| File | Purpose |
|---|---|
| `turnserver.conf` | Non-secret coturn options only. No secret and no `external-ip` placeholder. |
| `docker-compose.yml` | Local/loopback coturn. Allows loopback peers so the local forced-relay E2E works. |
| `docker-compose.public.yml` | Public/NAT overlay. Adds `--external-ip` and drops loopback peers. |

## Secret handling

`PTT_TURN_SECRET` must be identical for coturn and the Rust server.

Docker Compose expands the secret **before** the container starts:

```text
--static-auth-secret=${PTT_TURN_SECRET}
```

`turnserver.conf` never contains `${...}` — coturn does not expand environment
variables in that file, so a literal placeholder there would silently become
the secret. Rotate the secret by changing `PTT_TURN_SECRET` and restarting both
coturn and the server. Never commit a real secret.

## Local loopback

Use a Linux host, CI, or a Linux VM. See the Windows note below.

```sh
cd infra/coturn
export PTT_TURN_SECRET=dev-turn-secret
docker compose config >/dev/null   # also fails fast if the secret is unset
docker compose up -d
docker compose logs -f coturn
```

Stop it with `docker compose down`.

Start the Rust server with the same secret and a loopback TURN URL:

```sh
cd server
export PTT_TURN_SECRET=dev-turn-secret
export PTT_TURN_URLS='turn:127.0.0.1:3478?transport=udp'
# ...plus the usual PTT_SIGNAL_TOKEN / PTT_CHANNEL_TOKENS / PTT_SERVER_ADDR
cargo run --release
```

The frontend then receives coturn REST credentials in `ice_servers`.

## Public / NAT deployment

Use the overlay so coturn advertises the public relay address and does not
allow loopback peers:

```sh
cd infra/coturn
export PTT_TURN_SECRET='...'
export PTT_TURN_EXTERNAL_IP='203.0.113.10/10.0.0.5'   # or just PUBLIC_IP
docker compose -f docker-compose.yml -f docker-compose.public.yml up -d
```

`PTT_TURN_EXTERNAL_IP` is one of:

- `PUBLIC_IP` — the host holds the public address directly.
- `PUBLIC_IP/PRIVATE_IP` — the host is behind 1:1 NAT; coturn reports the public
  address in `XOR-RELAYED-ADDRESS` and maps it to the private interface.

Both values are interpolated by Compose at parse time, so the read-only
`turnserver.conf` stays placeholder-free.

Open UDP `3478` (STUN/TURN) and UDP `49152-65535` (relayed media). NAT must map
relay ports 1:1. Point the server's `PTT_TURN_URLS` at the publicly reachable
address, for example:

```sh
export PTT_TURN_URLS='turn:turn.example.com:3478?transport=udp'
```

## Verification

### 1. STUN reachable

```sh
docker run --rm --network host coturn/coturn:4.19.2 turnutils_stunclient 127.0.0.1
```

A binding response (with an `XOR-MAPPED-ADDRESS`) proves coturn is listening.

### 2. REST secret accepted

Allocates a relay and exchanges packets with a local peer. `turnutils_uclient
-W` derives the same `<expiry>[:user]` username and HMAC-SHA1 password that
`server/src/turn.rs` mints, so an authentication error means the coturn secret
and the server secret differ.

```sh
docker run --rm --network host -e PTT_TURN_SECRET \
  --entrypoint sh coturn/coturn:4.19.2 -c '
    turnutils_peer -p 3480 >/dev/null 2>&1 &
    peer=$!
    sleep 1
    turnutils_uclient -W "$PTT_TURN_SECRET" -p 3478 -e 127.0.0.1 -r 3480 127.0.0.1
    rc=$?
    kill $peer 2>/dev/null || true
    exit $rc
  '
```

### 3. End-to-end forced relay

The authoritative check is the browser harness in
`scripts/e2e/README.md#forced-relay-turn-e2e`. It forces Chromium to
`iceTransportPolicy: 'relay'`, asserts the selected ICE candidate pair is a
TURN relay, and asserts the server forwards RTP.

## Windows / Docker Desktop

Docker Desktop for Windows does not support `network_mode: host`, which this
configuration requires. Run coturn on a Linux host, in Linux CI, or in a Linux
VM. The config files themselves are platform-independent.

## Windows without Docker Desktop: WSL2 native coturn

The smallest local alternative is to run coturn **natively inside WSL2** and
run the whole forced-relay harness inside the same Linux environment. Do not
try to use `docker-compose.yml` here; it depends on Linux host networking.

Install a distro and enable systemd once:

```powershell
wsl --install -d Ubuntu
```

In `/etc/wsl.conf` inside the distro:

```ini
[boot]
systemd=true
```

Then `wsl --shutdown` and reopen the distro. Install coturn and run it with the
repo config plus the same REST secret the server uses:

```sh
sudo apt update
sudo apt install -y coturn
sudo turnserver \
  -c /mnt/e/opc/ptt/infra/coturn/turnserver.conf \
  --static-auth-secret=dev-turn-secret \
  --allow-loopback-peers \
  --log-file=stdout
```

`--allow-loopback-peers` is required for the loopback E2E. `turnserver.conf`
deliberately contains no secret, so pass `--static-auth-secret` on the command
line (or use a root-owned `/etc/turnserver.conf`).

Install the harness toolchain inside the distro (Node, Rust, and Chromium's
Linux system libraries), then run the whole forced-relay flow there:

```sh
cd /mnt/e/opc/ptt/frontend
npm install
npx playwright install --with-deps chromium
```

Run the Rust server, frontend, and Playwright Chromium **inside WSL2** so they
all share the Linux loopback interface:

```sh
cd /mnt/e/opc/ptt/server
export PTT_TURN_SECRET=dev-turn-secret
export PTT_TURN_URLS='turn:127.0.0.1:3478?transport=udp'
# ...plus PTT_SIGNAL_TOKEN / PTT_CHANNEL_TOKENS / PTT_SERVER_ADDR
cargo run --release
```

Keep the normal `turn-e2e.mjs` frontend/server env from
[`scripts/e2e/README.md`](../../scripts/e2e/README.md) and run `npm run turn`
from inside WSL2.

If the browser must stay on Windows, default WSL2 NAT only forwards selected
TCP ports; TURN needs UDP `3478` and the relay range `49152-65535`. Use WSL2
mirrored networking (`networkingMode=mirrored` in `.wslconfig`), a bridged Linux
VM, a separate Linux host, or a Linux CI runner instead. Running the whole
harness inside WSL2 avoids that forwarding problem entirely.
