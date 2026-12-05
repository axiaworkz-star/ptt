// Browser-level two-tab PTT check against the real Rust signaling server.
// Proves: browser -> WS signaling -> server relay -> WebRTC P2P -> "Connected".
import { chromium } from 'playwright-core';

const EXE = process.env.PTT_CHROME || undefined;
const APP = process.env.APP_URL || 'http://127.0.0.1:5173';
const HEALTH = 'http://127.0.0.1:8443/health';
const METRICS = 'http://127.0.0.1:8443/metrics';

async function metric(name) {
  const body = await (await fetch(METRICS)).text();
  const match = new RegExp(`^${name} (\\S+)$`, 'm').exec(body);
  return match === null ? '' : match[1];
}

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
  page.on('response', (r) => {
    if (r.status() >= 400) errors.push(`${name} HTTP ${r.status()} ${r.url()}`);
  });
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) {
      errors.push(`${name} console: ${m.text()}`);
    }
  });
  await page.goto(APP, { waitUntil: 'domcontentloaded' });
  return { ctx, page };
}

try {
  const c = await newTab('C');
  await c.page.waitForTimeout(500);
  await c.page.locator('#new-channel-name').fill('lobby');
  await c.page.getByRole('button', { name: 'Create channel' }).click();
  const createdRow = c.page.locator('li[role="listitem"]', { hasText: 'lobby' });
  await createdRow.waitFor({ timeout: 10000 });
  check('channel is listed while idle', await createdRow.isVisible());
  check(
    'create works without an active channel',
    (await c.page.locator('div[role="status"]').innerText()).trim() === 'Idle',
  );
  check(
    'no error alert after creating while idle',
    (await c.page.locator('[role="alert"]').count()) === 0,
  );
  await createdRow.getByRole('button', { name: /^Join channel/ }).click();
  await c.page
    .locator('div[role="status"]')
    .getByText('Connected', { exact: true })
    .waitFor({ timeout: 30000 });
  check('joining a listed channel connects', true);
  check(
    'created channel becomes current',
    await createdRow.getByText('current', { exact: true }).isVisible(),
  );
  await c.ctx.close();

  const a = await newTab('A');
  const b = await newTab('B');

  const connectA = a.page.getByRole('button', { name: 'Connect' });
  const connectB = b.page.getByRole('button', { name: 'Connect' });
  await connectA.click();
  await connectB.click();

  const statusA = a.page.locator('div[role="status"]');
  const statusB = b.page.locator('div[role="status"]');
  await statusA.getByText('Connected', { exact: true }).waitFor({ timeout: 30000 });
  await statusB.getByText('Connected', { exact: true }).waitFor({ timeout: 30000 });
  check('tab A reaches Connected', true);
  check('tab B reaches Connected', true);

  const health = await (await fetch(HEALTH)).text();
  check('server reports 2 live sockets', health.trim() === 'n=2', health);

  const btnA = a.page.locator('button[aria-label^="Push to talk"]');
  const box = await btnA.boundingBox();
  if (box === null) throw new Error('PTT button has no bounding box');

  await a.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await a.page.mouse.down();
  await a.page.waitForFunction(
    () => document.querySelector('button[aria-label^="Push to talk"]')?.getAttribute('aria-pressed') === 'true',
    null,
    { timeout: 5000 },
  );
  check('tab A enters transmitting state on hold', true);
  check('tab A shows TX badge', await statusA.getByText('TX', { exact: true }).isVisible());

  await a.page.mouse.up();
  await a.page.waitForFunction(
    () => document.querySelector('button[aria-label^="Push to talk"]')?.getAttribute('aria-pressed') === 'false',
    null,
    { timeout: 5000 },
  );
  check('tab A leaves transmitting state on release', true);

  const alertA = await a.page.locator('[role="alert"]').count();
  const alertB = await b.page.locator('[role="alert"]').count();
  check('no error alert in tab A', alertA === 0);
  check('no error alert in tab B', alertB === 0);

  await a.page.getByRole('button', { name: 'Disconnect' }).click();
  await a.page.getByRole('button', { name: 'Connect' }).waitFor({ timeout: 10000 });
  check('tab A returns to Idle after disconnect', (await statusA.innerText()).trim() === 'Idle');

  let participantsAfter = '';
  for (let i = 0; i < 20; i++) {
    participantsAfter = await metric('ptt_sfu_participants');
    if (participantsAfter === '1') break;
    await a.page.waitForTimeout(250);
  }
  check(
    'server drops the disconnected media participant',
    participantsAfter === '1',
    participantsAfter,
  );

  await a.page.getByRole('button', { name: 'Connect' }).click();
  await statusA.getByText('Connected', { exact: true }).waitFor({ timeout: 30000 });
  check('tab A reconnects after disconnect', true);
  check(
    'no error alert in tab A after reconnect',
    (await a.page.locator('[role="alert"]').count()) === 0,
  );

  let healthReconnect = '';
  let participantsReconnect = '';
  for (let i = 0; i < 20; i++) {
    healthReconnect = (await (await fetch(HEALTH)).text()).trim();
    participantsReconnect = await metric('ptt_sfu_participants');
    if (healthReconnect === 'n=2' && participantsReconnect === '2') break;
    await a.page.waitForTimeout(250);
  }
  check('server reports 2 live sockets after reconnect', healthReconnect === 'n=2', healthReconnect);
  check(
    'server re-registers the media participant after reconnect',
    participantsReconnect === '2',
    participantsReconnect,
  );

  check('no page/console errors', errors.length === 0, errors);
} catch (err) {
  failures.push(`exception: ${err.message}`);
  console.log(`  FAIL exception :: ${err.message}`);
} finally {
  await browser.close();
}

console.log('');
if (failures.length === 0) {
  console.log(`BROWSER E2E PASS: ${passed} checks`);
  process.exit(0);
}
console.log(`BROWSER E2E FAIL: ${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  - ${f}`);
process.exit(1);
