// End-to-end check against the real ptt-server binary over real WebSockets.
// Run with: node ptt-ws-e2e.mjs   (server must already be listening)
const BASE = 'ws://127.0.0.1:8443/ws';
const HTTP = 'http://127.0.0.1:8443';
const TOKEN = process.env.PTT_TOKEN || 'dev-token';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
  constructor(name, token = TOKEN) {
    this.name = name;
    this.token = token;
    this.queue = [];
    this.waiters = [];
    this.closed = false;
  }

  async connect() {
    const url = `${BASE}?token=${encodeURIComponent(this.token)}`;
    const ws = new WebSocket(url);
    this.ws = ws;

    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(arg);
      };
      const timer = setTimeout(
        () => done(reject, new Error(`${this.name}: connect timeout`)),
        5000,
      );
      ws.addEventListener('open', () => done(resolve));
      ws.addEventListener('error', () =>
        done(reject, new Error(`${this.name}: handshake failed`)),
      );
      ws.addEventListener('close', (ev) =>
        done(reject, new Error(`${this.name}: closed during connect (${ev.code})`)),
      );
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        msg = { type: '<unparseable>', raw: String(ev.data) };
      }
      const idx = this.waiters.findIndex((w) => w.type === msg.type);
      if (idx >= 0) {
        const [w] = this.waiters.splice(idx, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        this.queue.push(msg);
      }
    });
    ws.addEventListener('close', () => {
      this.closed = true;
    });
    return this;
  }

  send(obj) {
    this.ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
  }

  next(type, timeout = 3000) {
    const idx = this.queue.findIndex((m) => m.type === type);
    if (idx >= 0) return Promise.resolve(this.queue.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { type, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(
          new Error(
            `${this.name}: timeout waiting for "${type}" (queued: ${JSON.stringify(this.queue)})`,
          ),
        );
      }, timeout);
      this.waiters.push(waiter);
    });
  }

  async expectNone(type, ms = 400) {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (this.queue.some((m) => m.type === type)) return false;
      await sleep(50);
    }
    return true;
  }

  async waitClosed(ms = 2000) {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (this.closed) return true;
      await sleep(25);
    }
    return false;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

let passed = 0;
const failures = [];
function check(label, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`}`);
  }
}

const clients = [];
async function mk(name, token = TOKEN) {
  const c = await new Client(name, token).connect();
  clients.push(c);
  return c;
}

try {
  // 1. Handshake auth: wrong ?token= must be rejected before upgrade.
  let handshakeRejected = false;
  try {
    const bad = await new Client('intruder', 'wrong-token').connect();
    clients.push(bad);
  } catch {
    handshakeRejected = true;
  }
  check('wrong signal token rejected at handshake', handshakeRejected);

  // 2. Two peers join the same channel.
  const alice = await mk('alice');
  alice.send({ type: 'join', channel: 'ch-1', peer: 'alice', channelToken: 'abc' });
  const aJoined = await alice.next('joined');
  check(
    'alice joined with empty peer list',
    aJoined.channel === 'ch-1' && aJoined.peer === 'alice' && Array.isArray(aJoined.peers) && aJoined.peers.length === 0,
    aJoined,
  );

  const bob = await mk('bob');
  bob.send({ type: 'join', channel: 'ch-1', peer: 'bob', channelToken: 'abc' });
  const bJoined = await bob.next('joined');
  const aSawBob = await alice.next('peer_joined');
  check('bob sees alice in peers', JSON.stringify(bJoined.peers) === '["alice"]', bJoined);
  check('alice notified of bob joining', aSawBob.peer === 'bob', aSawBob);

  // 3. Health endpoint reflects live connections.
  const health = await (await fetch(`${HTTP}/health`)).text();
  check('health reports 2 live sockets', health.trim() === 'n=2', health);

  // 4. PTT key relay.
  alice.send({ type: 'key', down: true });
  const bKey = await bob.next('key');
  check(
    'bob receives alice key down',
    bKey.peer === 'alice' && bKey.down === true,
    bKey,
  );
  check('key is not echoed to sender', await alice.expectNone('key', 250));

  // 5. Targeted signaling (WebRTC offer).
  bob.send({ type: 'signal', to: 'alice', payload: { type: 'offer', sdp: 'v=0' } });
  const aSignal = await alice.next('signal');
  check(
    'targeted signal reaches alice with payload intact',
    aSignal.from === 'bob' && aSignal.payload.type === 'offer' && aSignal.payload.sdp === 'v=0',
    aSignal,
  );

  // 6. Broadcast signaling (to: null) excludes the sender.
  alice.send({ type: 'signal', to: null, payload: { type: 'answer', sdp: 'v=1' } });
  const bBroadcast = await bob.next('signal');
  check('broadcast signal reaches bob', bBroadcast.from === 'alice' && bBroadcast.payload.sdp === 'v=1', bBroadcast);

  // 7. Unknown signal target is dropped silently.
  bob.send({ type: 'signal', to: 'ghost', payload: { type: 'ice', candidate: 'x' } });
  check('unknown target dropped without error', await alice.expectNone('signal', 300));

  // 8. Protocol errors: key/signal before join.
  const dave = await mk('dave');
  dave.send({ type: 'key', down: true });
  const dNotJoined = await dave.next('error');
  check('key before join -> not_joined', dNotJoined.code === 'not_joined', dNotJoined);

  dave.send('{not valid json');
  const dBad = await dave.next('error');
  check('malformed JSON -> bad_message', dBad.code === 'bad_message', dBad);

  // 9. Wrong per-channel token closes the socket.
  const carol = await mk('carol');
  carol.send({ type: 'join', channel: 'ch-1', peer: 'carol', channelToken: 'nope' });
  const cErr = await carol.next('error');
  check('wrong channel token -> channel_token_invalid', cErr.code === 'channel_token_invalid', cErr);
  check('bad channel token closes socket', await carol.waitClosed());

  // 10. Duplicate peer id is rejected.
  dave.send({ type: 'join', channel: 'ch-1', peer: 'alice', channelToken: 'abc' });
  const dTaken = await dave.next('error');
  check('duplicate peer id -> peer_taken', dTaken.code === 'peer_taken', dTaken);
  check('peer_taken closes socket', await dave.waitClosed());

  // 11. Leave notifies remaining peers and clears membership.
  alice.send({ type: 'leave' });
  const bLeft = await bob.next('peer_left');
  check('bob notified alice left', bLeft.peer === 'alice', bLeft);

  alice.send({ type: 'signal', to: 'bob', payload: { type: 'ice' } });
  const aAfterLeave = await alice.next('error');
  check('signal after leave -> not_joined', aAfterLeave.code === 'not_joined', aAfterLeave);

  // 12. Abrupt close removes the peer from the channel.
  bob.close();
  check('bob socket closed', await bob.waitClosed());
  await sleep(200);
  const health2 = await (await fetch(`${HTTP}/health`)).text();
  check('health drops to 1 live socket', health2.trim() === 'n=1', health2);
} catch (err) {
  failures.push(`exception: ${err.message}`);
  console.log(`  FAIL exception :: ${err.message}`);
} finally {
  for (const c of clients) c.close();
  await sleep(150);
}

console.log('');
if (failures.length === 0) {
  console.log(`E2E PASS: ${passed} checks`);
  process.exit(0);
}
console.log(`E2E FAIL: ${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  - ${f}`);
process.exit(1);
