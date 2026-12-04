// Minimal probe: does inbound RTP actually reach the browser receiver?
import { chromium } from 'playwright-core';

const EXE = process.env.PTT_CHROME || undefined;
const APP = 'http://127.0.0.1:5173';

const CAPTURE = () => {
  window.__pttPcs = [];
  window.__pttStreams = [];
  const NativePc = window.RTCPeerConnection;
  const Wrapped = function (...args) {
    const pc = new NativePc(...args);
    window.__pttPcs.push(pc);
    return pc;
  };
  Wrapped.prototype = NativePc.prototype;
  window.RTCPeerConnection = Wrapped;
  const proto = window.AudioContext && window.AudioContext.prototype;
  if (proto) {
    const original = proto.createMediaStreamSource;
    proto.createMediaStreamSource = function (stream) {
      window.__pttStreams.push(stream);
      return original.call(this, stream);
    };
  }
};

const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve({ timeout: label }), ms)),
  ]);

const browser = await chromium.launch({
  ...(EXE ? { executablePath: EXE } : {}),
  headless: true,
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--allow-loopback-in-peer-connection',
    '--no-first-run',
  ],
});

async function tab(name) {
  const ctx = await browser.newContext({ permissions: ['microphone'] });
  await ctx.grantPermissions(['microphone'], { origin: APP });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log(`  [${name} console] ${m.text()}`);
  });
  page.on('pageerror', (e) => console.log(`  [${name} pageerror] ${e.message}`));
  await page.addInitScript(CAPTURE);
  await page.goto(APP, { waitUntil: 'domcontentloaded' });
  return page;
}

async function stats(page) {
  const result = await withTimeout(
    page.evaluate(async () => {
      const pc = (window.__pttPcs || [])[0];
      if (!pc) return { state: 'no-pc' };
      const report = await pc.getStats();
      const inbound = [];
      let dtlsState = null;
      let transportBytes = null;
      report.forEach((e) => {
        if (e.type === 'inbound-rtp' && e.kind === 'audio') inbound.push({ ...e });
        if (e.type === 'transport') {
          dtlsState = e.dtlsState;
          transportBytes = e.bytesReceived;
        }
      });
      const receivers = pc.getReceivers().map((r) => ({
        kind: r.track.kind,
        readyState: r.track.readyState,
        muted: r.track.muted,
        enabled: r.track.enabled,
      }));
      return {
        state: pc.connectionState,
        signalingState: pc.signalingState,
        iceState: pc.iceConnectionState,
        remoteSdpHasRecvonly: (pc.remoteDescription?.sdp || '').includes('a=recvonly'),
        localSdpRecvonly: (pc.localDescription?.sdp || '').includes('a=recvonly'),
        inbound,
        receivers,
        dtlsState,
        transportBytes,
        streamCount: (window.__pttStreams || []).length,
        opusLocal: (pc.localDescription?.sdp || '')
          .split(/\r?\n/)
          .filter((l) => /^(m=|a=(rtpmap|fmtp|mid|sendonly|recvonly|sendrecv|ssrc))/.test(l)),
        opusRemote: (pc.remoteDescription?.sdp || '')
          .split(/\r?\n/)
          .filter((l) => /^(m=|a=(rtpmap|fmtp|mid|sendonly|recvonly|sendrecv|ssrc))/.test(l)),
      };
    }, null),
    5000,
    'getStats',
  );
  return result;
}

try {
  const a = await tab('A');
  const b = await tab('B');
  await a.getByRole('button', { name: 'Connect' }).click();
  await b.getByRole('button', { name: 'Connect' }).click();
  await b.locator('div[role="status"]').getByText('Connected', { exact: true }).waitFor({ timeout: 40000 });
  await a.locator('div[role="status"]').getByText('Connected', { exact: true }).waitFor({ timeout: 40000 });
  console.log('both connected');

  await b.evaluate(() => {
    const pc = window.__pttPcs[0];
    const track = pc.getReceivers().map((r) => r.track).find((t) => t.kind === 'audio' && t.readyState === 'live');
    if (!track) return;
    const ctx = new AudioContext();
    const src = ctx.createMediaStreamSource(new MediaStream([track]));
    const gain = ctx.createGain();
    gain.gain.value = 0.2;
    src.connect(gain).connect(ctx.destination);
    window.__consumer = { ctx, src };
  });
  console.log('manual consumer attached on B');
  console.log('A before', JSON.stringify(await stats(a), null, 1));
  console.log('B before', JSON.stringify(await stats(b), null, 1));

  const ptt = a.locator('button[aria-label^="Push to talk"]');
  const box = await ptt.boundingBox();
  await a.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await a.mouse.down();
  await new Promise((r) => setTimeout(r, 4000));
  console.log('A during', JSON.stringify(await stats(a), null, 1));
  console.log('B during', JSON.stringify(await stats(b), null, 1));
  await a.mouse.up();

  const metrics = await (await fetch('http://127.0.0.1:8443/metrics')).text();
  console.log(
    metrics
      .split('\n')
      .filter((l) => /^ptt_(rtp|sfu)/.test(l))
      .join('\n'),
  );
} catch (err) {
  console.log('PROBE ERROR', err.message);
} finally {
  await browser.close();
}
