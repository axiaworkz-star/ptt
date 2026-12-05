// Forced-relay (TURN) E2E for the Phase 3 NAT + TURN exit criterion.
//
// Proves: Chromium is forced to `iceTransportPolicy: 'relay'`, two tabs reach
// "Connected" through the real server, the selected ICE candidate pair is a
// TURN relay (not host/srflx), and the SFU forwards RTP over that relay.
//
// Requires coturn (infra/coturn) plus a server started with PTT_TURN_SECRET and
// PTT_TURN_URLS. The app URL always gets `?ice=relay`, so the harness forces
// relay even if the frontend dev server was not started with
// VITE_PTT_FORCE_RELAY=1.
import { chromium } from 'playwright-core';

const EXE = process.env.PTT_CHROME || undefined;
const APP = process.env.APP_URL || 'http://127.0.0.1:5173';
const HTTP = process.env.PTT_HTTP_URL || 'http://127.0.0.1:8443';
const METRICS = `${HTTP}/metrics`;
const HEALTH = `${HTTP}/health`;
const WS_URL = process.env.PTT_WS_URL || 'ws://127.0.0.1:8443/ws?token=dev-token';
const CHANNEL = process.env.PTT_CHANNEL_ID || 'ch-1';
const CHANNEL_TOKEN = process.env.PTT_CHANNEL_TOKEN || 'abc';

function relayUrl(base) {
  const url = new URL(base);
  url.searchParams.set('ice', 'relay');
  return url.toString();
}

setTimeout(() => {
  console.log('HARNESS WATCHDOG after 240s');
  process.exit(3);
}, 240000);

const failures = [];
let passed = 0;
function check(label, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`}`);
  }
}

function diagnostics() {
  console.log('');
  console.log('TURN E2E DIAGNOSTICS');
  console.log(`  app:       ${relayUrl(APP)}`);
  console.log(`  metrics:   ${METRICS}`);
  console.log(`  signaling: ${WS_URL}`);
  console.log('  - Is coturn running and reachable?');
  console.log('      cd infra/coturn; PTT_TURN_SECRET=... docker compose up -d');
  console.log('  - Does the server use the SAME PTT_TURN_SECRET as coturn, and a');
  console.log('    reachable PTT_TURN_URLS (e.g. turn:127.0.0.1:3478?transport=udp)?');
  console.log('  - Is relay forced? Restart the dev server with VITE_PTT_FORCE_RELAY=1.');
  console.log('    This harness also appends ?ice=relay as a runtime override.');
  console.log('  - Docker Desktop for Windows does not support network_mode: host;');
  console.log('    run coturn on Linux, Linux CI, or a Linux VM.');
}

async function metric(name) {
  const body = await (await fetch(METRICS)).text();
  const line = body.split('\n').find((l) => l.startsWith(`${name} `));
  return line === undefined ? Number.NaN : Number(line.slice(name.length + 1));
}

async function waitForMetric(name, predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = Number.NaN;
  while (Date.now() < deadline) {
    last = await metric(name);
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 250));
  }
  return last;
}

function wsClient() {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(WS_URL);
    const queue = [];
    const waiters = [];
    socket.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      const index = waiters.findIndex((w) => w.type === msg.type);
      if (index >= 0) {
        const [waiter] = waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      } else {
        queue.push(msg);
      }
    });
    socket.addEventListener('error', () => reject(new Error('websocket error')));
    socket.addEventListener('open', () => {
      resolve({
        socket,
        send: (msg) => socket.send(JSON.stringify(msg)),
        next(type, timeoutMs = 5000) {
          const index = queue.findIndex((m) => m.type === type);
          if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
          return new Promise((res, rej) => {
            const waiter = { type, resolve: res };
            waiter.timer = setTimeout(() => {
              const at = waiters.indexOf(waiter);
              if (at >= 0) waiters.splice(at, 1);
              rej(new Error(`timed out waiting for ${type}`));
            }, timeoutMs);
            waiters.push(waiter);
          });
        },
      });
    });
  });
}

async function preflightTurn() {
  const client = await wsClient();
  try {
    client.send({
      type: 'join',
      channel: CHANNEL,
      peer: `turn-preflight-${Date.now()}`,
      channelToken: CHANNEL_TOKEN,
    });
    await client.next('joined');
    const ice = await client.next('ice_servers');
    const servers = Array.isArray(ice.servers) ? ice.servers : [];
    const urls = servers.flatMap((server) => (Array.isArray(server.urls) ? server.urls : []));
    const turnUrls = urls.filter((url) => url.startsWith('turn:') || url.startsWith('turns:'));
    if (turnUrls.length === 0) {
      throw new Error(
        `server advertised no TURN URLs: ${JSON.stringify(servers)}. ` +
          'Set PTT_TURN_SECRET and PTT_TURN_URLS on the server and restart it.',
      );
    }
    return turnUrls;
  } finally {
    await new Promise((resolve) => {
      client.socket.addEventListener('close', resolve, { once: true });
      client.socket.close();
    });
  }
}

const CAPTURE_PCS = () => {
  window.__pttPcs = [];
  const NativePc = window.RTCPeerConnection;
  if (!NativePc) return;
  const Wrapped = function (...args) {
    const pc = new NativePc(...args);
    window.__pttPcs.push(pc);
    return pc;
  };
  Wrapped.prototype = NativePc.prototype;
  window.RTCPeerConnection = Wrapped;
};

const browser = await chromium.launch({
  ...(EXE ? { executablePath: EXE } : {}),
  headless: true,
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--allow-loopback-in-peer-connection',
    '--no-first-run',
    '--disable-features=Translate,MediaRouter',
  ],
});

const errors = [];
async function newTab(name) {
  const ctx = await browser.newContext({ permissions: ['microphone'] });
  await ctx.grantPermissions(['microphone'], { origin: new URL(APP).origin });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${name} pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) {
      errors.push(`${name} console: ${m.text()}`);
    }
  });
  await page.addInitScript(CAPTURE_PCS);
  await page.goto(relayUrl(APP), { waitUntil: 'domcontentloaded' });
  return { name, ctx, page };
}

async function waitForApp() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(APP);
      if (res.ok) return;
    } catch {
      // dev server still starting
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`frontend never became ready at ${APP}`);
}

async function candidatePairs(page) {
  return page.evaluate(async () => {
    const pcs = window.__pttPcs || [];
    const out = [];
    for (const pc of pcs) {
      const report = await pc.getStats();
      const byId = new Map();
      report.forEach((entry) => byId.set(entry.id, entry));
      let pair = null;
      report.forEach((entry) => {
        if (
          entry.type === 'candidate-pair' &&
          entry.state === 'succeeded' &&
          entry.nominated === true
        ) {
          pair = entry;
        }
      });
      if (pair === null) {
        report.forEach((entry) => {
          if (entry.type === 'transport' && entry.selectedCandidatePairId !== undefined) {
            pair = byId.get(entry.selectedCandidatePairId) ?? null;
          }
        });
      }
      if (pair === null) {
        out.push({ state: pc.connectionState, pair: null });
        continue;
      }
      const local = byId.get(pair.localCandidateId);
      const remote = byId.get(pair.remoteCandidateId);
      out.push({
        state: pc.connectionState,
        localType: local?.candidateType ?? null,
        localProtocol: local?.protocol ?? null,
        remoteType: remote?.candidateType ?? null,
      });
    }
    return out;
  });
}

async function waitForRelay(page, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let last = [];
  while (Date.now() < deadline) {
    last = await candidatePairs(page);
    if (last.some((entry) => entry.state === 'connected' && entry.localType === 'relay')) {
      return { ok: true, pairs: last };
    }
    await page.waitForTimeout(250);
  }
  return { ok: false, pairs: last };
}

try {
  console.log('STEP preflight TURN credentials');
  let turnUrls;
  try {
    turnUrls = await preflightTurn();
  } catch (cause) {
    throw new Error(`TURN preflight failed: ${cause.message}`);
  }
  check('server advertises TURN ICE URLs', turnUrls.length > 0, turnUrls);
  console.log(`  info TURN URLs: ${turnUrls.join(', ')}`);

  console.log('STEP wait for frontend');
  await waitForApp();

  const a = await newTab('A');
  const b = await newTab('B');

  console.log('STEP connect both tabs (relay-only)');
  await a.page.getByRole('button', { name: 'Connect' }).click();
  await b.page.getByRole('button', { name: 'Connect' }).click();

  const statusA = a.page.locator('div[role="status"]');
  const statusB = b.page.locator('div[role="status"]');
  try {
    await statusA.getByText('Connected', { exact: true }).waitFor({ timeout: 40000 });
    await statusB.getByText('Connected', { exact: true }).waitFor({ timeout: 40000 });
  } catch {
    throw new Error(
      'tabs never reached Connected with relay-only ICE; TURN is likely unreachable ' +
        'or coturn rejects the REST credentials',
    );
  }
  check('tab A reaches Connected through TURN', true);
  check('tab B reaches Connected through TURN', true);

  const participants = await waitForMetric('ptt_sfu_participants', (v) => v === 2);
  check('both tabs register as SFU participants', participants === 2, participants);

  console.log('STEP assert selected candidate pair is relay');
  const relayA = await waitForRelay(a.page);
  const relayB = await waitForRelay(b.page);
  check('tab A selected a TURN relay candidate', relayA.ok, relayA.pairs);
  check('tab B selected a TURN relay candidate', relayB.ok, relayB.pairs);

  if (!relayA.ok || !relayB.ok) {
    throw new Error('ICE did not select a relay candidate; relay was not forced or TURN failed');
  }

  console.log('STEP verify RTP forwarding over the relay');
  const packetsBefore = await metric('ptt_rtp_packets_forwarded_total');
  const ptt = a.page.locator('button[aria-label^="Push to talk"]');
  const box = await ptt.boundingBox();
  if (box === null) throw new Error('PTT button has no bounding box');
  await a.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await a.page.mouse.down();
  await a.page.waitForFunction(
    () =>
      document.querySelector('button[aria-label^="Push to talk"]')?.getAttribute('aria-pressed') ===
      'true',
    null,
    { timeout: 5000 },
  );
  const packetsDuring = await waitForMetric(
    'ptt_rtp_packets_forwarded_total',
    (v) => Number.isFinite(packetsBefore) && v > packetsBefore,
    15000,
  );
  await a.page.mouse.up();
  check(
    'SFU forwards RTP while peers are relayed',
    Number.isFinite(packetsBefore) && packetsDuring > packetsBefore,
    { packetsBefore, packetsDuring },
  );

  const alerts = await Promise.all([
    a.page.locator('[role="alert"]').count(),
    b.page.locator('[role="alert"]').count(),
  ]);
  check('no error alerts in either tab', alerts.every((n) => n === 0), alerts);
  check('no page/console errors', errors.length === 0, errors);

  const health = (await (await fetch(HEALTH)).text()).trim();
  check('server reports 2 live sockets', health === 'n=2', health);
} catch (err) {
  failures.push(`exception: ${err.message}`);
  console.log(`  FAIL exception :: ${err.message}`);
  diagnostics();
} finally {
  await browser.close();
}

console.log('');
if (failures.length === 0) {
  console.log(`TURN E2E PASS: ${passed} checks`);
  process.exit(0);
}
console.log(`TURN E2E FAIL: ${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  - ${f}`);
process.exit(1);
