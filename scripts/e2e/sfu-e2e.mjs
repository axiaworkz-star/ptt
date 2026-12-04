// Slice 8 E2E: five fake-mic browser tabs on one channel through the Rust SFU.
// Asserts RTP-level delivery to each subscriber (packet flow, Opus PT, SSRC,
// zero loss, gate stops flow) plus the private-channel denial path.
import { chromium } from 'playwright-core';

const EXE = process.env.PTT_CHROME || undefined;
const APP = process.env.APP_URL || 'http://127.0.0.1:5173';
const HTTP = 'http://127.0.0.1:8443';
const WS_URL = 'ws://127.0.0.1:8443/ws?token=dev-token';
const CHANNEL = 'ch-1';
const CHANNEL_TOKEN = process.env.PTT_CHANNEL_TOKEN || 'abc';
const TAB_COUNT = 5;

setTimeout(() => { console.log('HARNESS WATCHDOG after 240s'); process.exit(3); }, 240000);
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

async function metric(name) {
  const body = await (await fetch(`${HTTP}/metrics`)).text();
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

const CAPTURE_STREAMS = () => {
  window.__pttStreams = [];
  window.__pttPcs = [];
  const proto = window.AudioContext && window.AudioContext.prototype;
  if (proto) {
    const original = proto.createMediaStreamSource;
    proto.createMediaStreamSource = function (stream) {
      window.__pttStreams.push(stream);
      return original.call(this, stream);
    };
  }
  const NativePc = window.RTCPeerConnection;
  if (NativePc) {
    const Wrapped = function (...args) {
      const pc = new NativePc(...args);
      window.__pttPcs.push(pc);
      return pc;
    };
    Wrapped.prototype = NativePc.prototype;
    window.RTCPeerConnection = Wrapped;
  }
};

async function inboundAudioStats(page) {
  return page.evaluate(async () => {
    const pc = (window.__pttPcs || [])[0];
    if (!pc) return { state: 'no-pc' };
    const report = await pc.getStats();
    const out = { state: pc.connectionState, inbound: [], transport: [] };
    report.forEach((entry) => {
      if (entry.type === 'inbound-rtp' && entry.kind === 'audio') {
        out.inbound.push({
          ssrc: entry.ssrc,
          mid: entry.mid,
          packetsReceived: entry.packetsReceived,
          packetsLost: entry.packetsLost,
          bytesReceived: entry.bytesReceived,
          jitter: entry.jitter,
          audioLevel: entry.audioLevel,
          totalAudioEnergy: entry.totalAudioEnergy,
        });
      }
      if (entry.type === 'transport') {
        out.transport.push({ dtlsState: entry.dtlsState, bytesReceived: entry.bytesReceived });
      }
    });
    return out;
  });
}

async function streamLevels(page) {
  return page.evaluate(async () => {
    const streams = window.__pttStreams || [];
    const measure = async (stream) => {
      const ctx = new AudioContext();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const data = new Float32Array(analyser.fftSize);
      let peak = 0;
      const deadline = performance.now() + 400;
      while (performance.now() < deadline) {
        analyser.getFloatTimeDomainData(data);
        for (let i = 0; i < data.length; i += 1) peak = Math.max(peak, Math.abs(data[i]));
        await new Promise((r) => setTimeout(r, 40));
      }
      await ctx.close();
      return peak;
    };
    const levels = [];
    for (const stream of streams) levels.push(await measure(stream));
    return { count: streams.length, levels };
  });
}

async function samplePeak(page, durationMs) {
  return page.evaluate(async (duration) => {
    const streams = window.__pttStreams || [];
    const stream = streams.length === 0 ? null : streams[streams.length - 1];
    if (stream === null) return { peak: null, tracks: 0, state: 'no-stream' };
    const track = stream.getAudioTracks()[0];
    const ctx = new AudioContext();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);
    const data = new Float32Array(analyser.fftSize);
    let peak = 0;
    const deadline = performance.now() + duration;
    while (performance.now() < deadline) {
      analyser.getFloatTimeDomainData(data);
      for (let i = 0; i < data.length; i += 1) peak = Math.max(peak, Math.abs(data[i]));
      await new Promise((r) => setTimeout(r, 40));
    }
    await ctx.close();
    return { peak, tracks: stream.getAudioTracks().length, state: track ? track.readyState : 'none' };
  }, durationMs);
}

async function inboundAudio(page) {
  return Promise.race([
    page.evaluate(async () => {
      const pc = (window.__pttPcs || [])[0];
      if (!pc) return null;
      const report = await pc.getStats();
      const codecs = new Map();
      report.forEach((s) => {
        if (s.type === 'codec') codecs.set(s.id, s);
      });
      let audio = null;
      report.forEach((s) => {
        if (s.type === 'inbound-rtp' && s.kind === 'audio') audio = s;
      });
      if (audio === null) return null;
      const codec = codecs.get(audio.codecId);
      return {
        packetsReceived: audio.packetsReceived ?? -1,
        packetsLost: audio.packetsLost ?? -1,
        packetsDiscarded: audio.packetsDiscarded ?? -1,
        ssrc: audio.ssrc ?? 0,
        mid: audio.mid ?? '',
        pt: codec ? (codec.payloadType ?? -1) : -1,
        emitted: audio.jitterBufferEmittedCount ?? -1,
      };
    }),
    new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 8000)),
  ]);
}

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
  await ctx.grantPermissions(['microphone'], { origin: APP });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${name} pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) {
      errors.push(`${name} console: ${m.text()}`);
    }
  });
  await page.addInitScript(CAPTURE_STREAMS);
  await page.goto(APP, { waitUntil: 'domcontentloaded' });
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
  throw new Error('dev server never became ready');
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
    socket.addEventListener('open', () => {
      resolve({
        socket,
        send: (msg) => socket.send(JSON.stringify(msg)),
        next(type, timeoutMs = 4000) {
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
    socket.addEventListener('error', () => reject(new Error('websocket error')));
  });
}

try {
  console.log('STEP launching');
  await waitForApp();
  console.log('STEP app reachable');

  const tabs = [];
  for (let i = 0; i < TAB_COUNT; i += 1) {
    console.log(`STEP open tab T${i + 1}`);
    tabs.push(await newTab(`T${i + 1}`));
  }

  for (const tab of tabs) {
    console.log(`STEP connect ${tab.name}`);
    await tab.page.getByRole('button', { name: 'Connect' }).click();
  }
  for (const tab of tabs) {
    console.log(`STEP await connected ${tab.name}`);
    const status = tab.page.locator('div[role="status"]');
    await status.getByText('Connected', { exact: true }).waitFor({ timeout: 40000 });
  }
  check(`${TAB_COUNT} tabs reach Connected`, true);

  const participants = await waitForMetric('ptt_sfu_participants', (v) => v === TAB_COUNT);
  check(`${TAB_COUNT} SFU participants registered`, participants === TAB_COUNT, participants);

  const packetsBefore = await metric('ptt_rtp_packets_forwarded_total');

  const speaker = tabs[0];
  const ptt = speaker.page.locator('button[aria-label^="Push to talk"]');
  const box = await ptt.boundingBox();
  if (box === null) throw new Error('PTT button has no bounding box');
  await speaker.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await speaker.page.mouse.down();
  await speaker.page.waitForFunction(
    () =>
      document.querySelector('button[aria-label^="Push to talk"]')?.getAttribute('aria-pressed') ===
      'true',
    null,
    { timeout: 5000 },
  );
  await new Promise((r) => setTimeout(r, 1200));

  console.log('STEP sampling subscribers');
  const held = [];
  for (const tab of tabs.slice(1)) held.push({ tab, stats: await inboundAudio(tab.page) });
  const packetsDuring = await metric('ptt_rtp_packets_forwarded_total');
  check(
    'RTP packets forwarded to subscribers',
    Number.isFinite(packetsBefore) && packetsDuring > packetsBefore,
    { packetsBefore, packetsDuring },
  );

  for (const { tab, stats } of held) {
    check(
      `${tab.name} receives SFU audio RTP`,
      stats !== null && stats.timeout !== true && stats.packetsReceived > 0,
      stats,
    );
    check(`${tab.name} inbound stream is Opus PT 111`, stats !== null && stats.pt === 111, stats);
    check(
      `${tab.name} inbound SSRC/mid are bound`,
      stats !== null && stats.ssrc !== 0 && stats.mid !== '',
      stats,
    );
    check(`${tab.name} reports no RTP loss`, stats !== null && stats.packetsLost === 0, stats);
  }

  await speaker.page.mouse.up();
  await speaker.page.waitForFunction(
    () =>
      document.querySelector('button[aria-label^="Push to talk"]')?.getAttribute('aria-pressed') ===
      'false',
    null,
    { timeout: 5000 },
  );
  await new Promise((r) => setTimeout(r, 1200));
  const settled = [];
  for (const tab of tabs.slice(1)) settled.push({ tab, stats: await inboundAudio(tab.page) });
  await new Promise((r) => setTimeout(r, 1000));
  const quiet = [];
  for (const tab of tabs.slice(1)) quiet.push({ tab, stats: await inboundAudio(tab.page) });
  for (let i = 0; i < settled.length; i += 1) {
    const before = settled[i].stats;
    const after = quiet[i].stats;
    check(
      `${settled[i].tab.name} stops receiving RTP after floor release`,
      before !== null &&
        after !== null &&
        before.timeout !== true &&
        after.timeout !== true &&
        after.packetsReceived - before.packetsReceived === 0,
      { settled: before?.packetsReceived, quiet: after?.packetsReceived },
    );
  }
  if (process.env.DIAG === '1') {
    console.log('  DIAG held', JSON.stringify(held.map((h) => h.stats)));
    console.log(
      '  DIAG T2 status',
      (await tabs[1].page.locator('div[role="status"]').innerText()).replace(/\s+/g, ' '),
    );
  }

  const participantsBeforeDeny = await metric('ptt_sfu_participants');
  console.log('STEP private denial');
  const owner = await wsClient();
  const ownerPeer = `owner-${Date.now()}`;
  owner.send({ type: 'join', channel: CHANNEL, peer: ownerPeer, channelToken: CHANNEL_TOKEN });
  await owner.next('joined');
  await owner.next('ice_servers');
  owner.send({ type: 'channel_create', name: `secret-${Date.now()}`, kind: 'private' });
  const created = await owner.next('channel_created');
  check('owner creates a private channel', created.invite_token !== undefined, created);

  const mallory = await wsClient();
  mallory.send({
    type: 'join',
    channel: created.channel.id,
    peer: `mallory-${Date.now()}`,
  });
  const denied = await mallory.next('error');
  check(
    'non-member join is denied',
    denied.code === 'channel_token_invalid' || denied.code === 'not_member',
    denied,
  );
  const joinedLeaked = await mallory.next('joined', 600).then(
    () => true,
    () => false,
  );
  check('denied peer never receives joined', joinedLeaked === false);
  const serversLeaked = await mallory.next('ice_servers', 300).then(
    () => true,
    () => false,
  );
  check('denied peer receives no ICE servers', serversLeaked === false);
  const participantsAfterDeny = await metric('ptt_sfu_participants');
  check(
    'denied join creates no SFU participant',
    participantsAfterDeny === participantsBeforeDeny,
    { participantsBeforeDeny, participantsAfterDeny },
  );
  owner.socket.close();
  mallory.socket.close();

  const alerts = await Promise.all(tabs.map((t) => t.page.locator('[role="alert"]').count()));
  check('no error alerts in the 5 tabs', alerts.every((n) => n === 0), alerts);
  check('no page/console errors', errors.length === 0, errors);
} catch (err) {
  failures.push(`exception: ${err.message}`);
  console.log(`  FAIL exception :: ${err.stack}`);
} finally {
  await browser.close();
}

console.log('');
if (failures.length === 0) {
  console.log(`SFU E2E PASS: ${passed} checks`);
  process.exit(0);
}
console.log(`SFU E2E FAIL: ${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  - ${f}`);
process.exit(1);
