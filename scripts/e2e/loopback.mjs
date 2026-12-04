// Ground truth: fake-mic level, AudioContext state, and loopback decode.
import { chromium } from 'playwright-core';

const EXE = process.env.PTT_CHROME || undefined;
const APP = 'http://127.0.0.1:5179';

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

const ctx = await browser.newContext({ permissions: ['microphone'] });
await ctx.grantPermissions(['microphone'], { origin: APP });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto(APP, { waitUntil: 'domcontentloaded' });

const result = await page.evaluate(async () => {
  const measure = (stream, ms) =>
    new Promise(async (resolve) => {
      const audio = new AudioContext();
      const initialState = audio.state;
      try {
        await audio.resume();
      } catch (err) {
        // report below
      }
      const source = audio.createMediaStreamSource(stream);
      const analyser = audio.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser);
      const data = new Float32Array(analyser.fftSize);
      const started = performance.now();
      let peak = 0;
      let rms = 0;
      let reads = 0;
      const timer = setInterval(() => {
        analyser.getFloatTimeDomainData(data);
        let sum = 0;
        for (const sample of data) {
          peak = Math.max(peak, Math.abs(sample));
          sum += sample * sample;
        }
        rms = Math.max(rms, Math.sqrt(sum / data.length));
        reads += 1;
        if (performance.now() - started > ms) {
          clearInterval(timer);
          resolve({ peak, rms, reads, initialState, state: audio.state });
          audio.close().catch(() => {});
        }
      }, 50);
    });

  const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
  const local = await measure(mic, 1500);

  const pc1 = new RTCPeerConnection();
  const pc2 = new RTCPeerConnection();
  pc1.onicecandidate = (e) => e.candidate && pc2.addIceCandidate(e.candidate);
  pc2.onicecandidate = (e) => e.candidate && pc1.addIceCandidate(e.candidate);
  const remote = new MediaStream();
  pc2.ontrack = (e) => remote.addTrack(e.track);
  for (const track of mic.getTracks()) pc1.addTrack(track, mic);

  await pc1.setLocalDescription(await pc1.createOffer());
  await pc2.setRemoteDescription(pc1.localDescription);
  await pc2.setLocalDescription(await pc2.createAnswer());
  await pc1.setRemoteDescription(pc2.localDescription);

  await new Promise((r) => setTimeout(r, 1500));
  const remoteLevel = await measure(remote, 1500);

  const stats = [];
  (await pc2.getStats()).forEach((s) => {
    if (s.type === 'inbound-rtp' && s.kind === 'audio') {
      stats.push({
        packetsReceived: s.packetsReceived,
        packetsDiscarded: s.packetsDiscarded,
        totalSamplesReceived: s.totalSamplesReceived,
        jitterBufferEmittedCount: s.jitterBufferEmittedCount,
        audioLevel: s.audioLevel,
        codecId: s.codecId,
        ssrc: s.ssrc,
        mid: s.mid,
      });
    }
  });

  return { local, remote: remoteLevel, tracks: remote.getTracks().length, stats };
});

console.log(JSON.stringify(result, null, 1));
await browser.close();
