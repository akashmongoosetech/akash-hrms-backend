/**
 * Socket-level integration tests for the HRMS chat / call signaling layer.
 *
 * Runs against a live backend (localhost:5000) with two authenticated users.
 * Exercises: auth rejection, presence sync, message delivery, the full call
 * signaling handshake (initiate -> incoming/calling -> offer -> accept ->
 * answer -> ICE -> probe -> end), and the error paths (self call, invalid
 * receiver, receiver offline, receiver busy).
 *
 * Usage: node tests/socket-integration.test.js
 *
 * Prerequisites: backend running on :5000 with the local test DB. The three
 * user ids below are local seed fixtures; adjust them if your DB differs.
 */
const path = require('path');
const backendDir = path.join(__dirname, '..');
const frontendDir = path.join(backendDir, '..', 'akash-hrms-frontend');

const { io } = require(path.join(frontendDir, 'node_modules', 'socket.io-client'));
const jwt = require(path.join(backendDir, 'node_modules', 'jsonwebtoken'));
const fs = require('fs');

const env = fs.readFileSync(path.join(backendDir, '.env'), 'utf8');
const JWT_SECRET = env.match(/^JWT_SECRET=(.*)$/m)[1].trim();
const BASE = 'http://localhost:5000';

const CALLER_ID = '6afca0330840e89ecaa8d64b'; // testemp@gmail.com
const RECEIVER_ID = '6afca2480e1ef45d91e027e3'; // priya.verma@example.test
const STRANGER_ID = '6afc75c78d71da0760407475'; // akashraikwar7633@gmail.com

const tokenFor = (id) => jwt.sign({ id }, JWT_SECRET, { expiresIn: '1h' });

const results = [];
let failures = 0;
const check = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail });
  if (!cond) failures += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait for a specific event, with timeout. Resolves payload or null. */
const waitFor = (socket, event, timeoutMs = 4000, predicate = () => true) =>
  new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        socket.off(event, handler);
        resolve(null);
      }
    }, timeoutMs);
    const handler = (payload) => {
      if (!predicate(payload)) return;
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(payload);
    };
    socket.on(event, handler);
  });

const connect = (userId, opts = {}) =>
  io(BASE, {
    transports: ['websocket'],
    reconnection: false,
    timeout: 5000,
    auth: { token: tokenFor(userId), deviceSessionId: opts.session || `test-${userId}` },
  });

const onceConnected = (socket, timeoutMs = 5000) =>
  new Promise((resolve, reject) => {
    if (socket.connected) return resolve();
    const timer = setTimeout(() => reject(new Error('connect timeout')), timeoutMs);
    socket.on('connect', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.on('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

const FAKE_SDP = {
  type: 'offer',
  sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n',
};
const FAKE_ANSWER = { type: 'answer', sdp: FAKE_SDP.sdp };
const FAKE_CANDIDATE = {
  candidate: 'candidate:1 1 UDP 2122252543 192.168.1.5 54321 typ host',
  sdpMid: '0',
  sdpMLineIndex: 0,
};

(async () => {
  console.log('=== HRMS socket integration tests ===\n');

  // -------------------------------------------------------------------------
  // 1. Authentication
  // -------------------------------------------------------------------------
  console.log('-- auth --');
  {
    const bad = io(BASE, {
      transports: ['websocket'],
      reconnection: false,
      timeout: 4000,
      auth: { token: 'not-a-jwt' },
    });
    const err = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(new Error('no rejection')), 4500);
      bad.on('connect_error', (e) => {
        clearTimeout(t);
        resolve(e);
      });
      bad.on('connect', () => {
        clearTimeout(t);
        resolve(new Error('connected with bad token'));
      });
    });
    check('invalid JWT is rejected', err && /auth/i.test(String(err.message)), String(err && err.message));
    bad.close();
  }

  const caller = connect(CALLER_ID, { session: 'caller-A' });
  const receiver = connect(RECEIVER_ID, { session: 'receiver-A' });
  try {
    await Promise.all([onceConnected(caller), onceConnected(receiver)]);
    check('both users connect with valid JWTs', true);
  } catch (err) {
    check('both users connect with valid JWTs', false, err.message);
    process.exit(1);
  }

  // -------------------------------------------------------------------------
  // 2. Presence
  // -------------------------------------------------------------------------
  console.log('\n-- presence --');
  {
    const snapshotP = waitFor(caller, 'chat:presence:snapshot', 4000);
    caller.emit('chat:presence:sync', { userIds: [RECEIVER_ID, STRANGER_ID] });
    const snap = await snapshotP;
    check('presence snapshot delivered to requester', !!snap, JSON.stringify(snap));
    const list = (snap && snap.presences) || [];
    const recv = list.find((p) => p.userId === RECEIVER_ID);
    check('receiver reported online', recv && recv.isOnline === true, JSON.stringify(recv));
    check('snapshot only contains requested ids', list.every((p) => [RECEIVER_ID, STRANGER_ID].includes(p.userId)));

    const changeP = waitFor(caller, 'user:presence:change', 4000, (p) => p.userId === RECEIVER_ID);
    // Force a transition: receiver disconnects.
    receiver.close();
    const change = await changeP;
    check('offline transition broadcast on disconnect', change && change.isOnline === false, JSON.stringify(change));

    // Reconnect the receiver for the messaging/call tests.
    receiver.close();
  }

  const receiver2 = connect(RECEIVER_ID, { session: 'receiver-B' });
  try {
    await onceConnected(receiver2);
    check('receiver reconnects', true);
  } catch (err) {
    check('receiver reconnects', false, err.message);
    process.exit(1);
  }

  // -------------------------------------------------------------------------
  // 3. Messaging (HTTP send -> socket newMessage to both parties)
  // -------------------------------------------------------------------------
  console.log('\n-- messaging --');
  {
    const token = tokenFor(CALLER_ID);
    const text = `integration-test-${Date.now()}`;
    const gotCaller = waitFor(caller, 'newMessage', 5000, (m) => m.message === text);
    const gotReceiver = waitFor(receiver2, 'newMessage', 5000, (m) => m.message === text);

    const res = await fetch(`${BASE}/api/chats/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ receiverId: RECEIVER_ID, message: text }),
    });
    const body = await res.json().catch(() => ({}));
    check('POST /api/chats/send succeeds', res.ok, `HTTP ${res.status} ${JSON.stringify(body).slice(0, 200)}`);

    const [a, b] = await Promise.all([gotCaller, gotReceiver]);
    check('sender receives newMessage', !!a);
    check('receiver receives newMessage', !!b);
    check('message payload carries sender id', b && b.sender && b.sender._id === CALLER_ID, JSON.stringify(b && b.sender));
  }

  // -------------------------------------------------------------------------
  // 4. Error paths
  // -------------------------------------------------------------------------
  console.log('\n-- call error paths --');
  {
    const errP = waitFor(caller, 'call:error', 4000);
    caller.emit('call:initiate', { receiverId: CALLER_ID, callType: 'voice' });
    const e1 = await errP;
    check('self-call rejected', e1 && e1.code === 'self_call', JSON.stringify(e1));

    const errP2 = waitFor(caller, 'call:error', 4000);
    caller.emit('call:initiate', { receiverId: '000000000000000000000000', callType: 'voice' });
    const e2 = await errP2;
    check('unknown receiver rejected', e2 && e2.code === 'user_not_found', JSON.stringify(e2));

    const errP3 = waitFor(caller, 'call:error', 4000);
    caller.emit('call:initiate', { receiverId: 'not-an-objectid', callType: 'voice' });
    const e3 = await errP3;
    check('malformed receiver id rejected', e3 && e3.code === 'invalid_receiver', JSON.stringify(e3));
  }

  // receiver_offline: disconnect the receiver temporarily.
  {
    receiver2.close();
    await sleep(300);
    const errP = waitFor(caller, 'call:error', 4000);
    caller.emit('call:initiate', { receiverId: RECEIVER_ID, callType: 'voice' });
    const e = await errP;
    check('offline receiver rejected', e && e.code === 'receiver_offline', JSON.stringify(e));
  }

  const receiver3 = connect(RECEIVER_ID, { session: 'receiver-C' });
  await onceConnected(receiver3).catch(() => null);

  // -------------------------------------------------------------------------
  // 5. Full call handshake
  // -------------------------------------------------------------------------
  console.log('\n-- call handshake (voice) --');
  let callId = null;
  {
    const incomingP = waitFor(receiver3, 'call:incoming', 5000);
    const callingP = waitFor(caller, 'call:calling', 5000);

    caller.emit('call:initiate', { receiverId: RECEIVER_ID, callType: 'voice' });

    const incoming = await incomingP;
    const calling = await callingP;

    check('receiver gets call:incoming before caller gets call:calling', !!incoming && !!calling, JSON.stringify({ incoming, calling }));
    check('incoming carries caller id/type', incoming && incoming.callerId === CALLER_ID && incoming.callType === 'voice', JSON.stringify(incoming));
    callId = (calling && calling.callId) || (incoming && incoming.callId);
    check('server-generated callId is an ObjectId', /^[0-9a-f]{24}$/i.test(String(callId)), String(callId));
    check('incoming and calling share the same callId', incoming && calling && incoming.callId === calling.callId);

    // Caller relays an offer once the call id is known.
    const offerP = waitFor(receiver3, 'call:offer', 4000);
    caller.emit('call:offer', { callId, sdp: FAKE_SDP });
    const offer = await offerP;
    check('offer relayed to receiver', !!offer && offer.sdp && offer.sdp.type === 'offer', JSON.stringify(offer && offer.sdp && offer.sdp.type));

    // Receiver accepts.
    const callerAcceptP = waitFor(caller, 'call:accept', 4000, (p) => p.callId === callId);
    const receiverAcceptP = waitFor(receiver3, 'call:accept', 4000, (p) => p.callId === callId);
    receiver3.emit('call:accept', { callId });
    const [ca, ra] = await Promise.all([callerAcceptP, receiverAcceptP]);
    check('call:accept broadcast to BOTH participants', !!ca && !!ra);

    // Receiver answers.
    const answerP = waitFor(caller, 'call:answer', 4000);
    receiver3.emit('call:answer', { callId, sdp: FAKE_ANSWER });
    const answer = await answerP;
    check('answer relayed to caller', !!answer && answer.sdp && answer.sdp.type === 'answer');

    // ICE both directions.
    const iceToReceiver = waitFor(receiver3, 'call:ice-candidate', 4000);
    caller.emit('call:ice-candidate', { callId, candidate: FAKE_CANDIDATE });
    const ic1 = await iceToReceiver;
    check('caller ICE relayed to receiver', !!ic1 && ic1.candidate && typeof ic1.candidate.candidate === 'string');

    const iceToCaller = waitFor(caller, 'call:ice-candidate', 4000);
    receiver3.emit('call:ice-candidate', { callId, candidate: FAKE_CANDIDATE });
    const ic2 = await iceToCaller;
    check('receiver ICE relayed to caller', !!ic2);

    // Probe reports the call as active.
    const probeP = waitFor(caller, 'call:probe:result', 4000);
    caller.emit('call:probe', { callId });
    const probe = await probeP;
    check('probe reports active call', probe && probe.active === true && probe.callId === callId, JSON.stringify(probe));
  }

  // -------------------------------------------------------------------------
  // 6. Signaling guards
  // -------------------------------------------------------------------------
  console.log('\n-- signaling guards --');
  {
    // A non-participant must not be able to relay into the call.
    const stranger = connect(STRANGER_ID, { session: 'stranger' });
    await onceConnected(stranger).catch(() => null);
    const errP = waitFor(stranger, 'call:error', 4000);
    const strangerOffer = waitFor(caller, 'call:offer', 2500);
    stranger.emit('call:offer', { callId, sdp: FAKE_SDP });
    const e = await errP;
    check('non-participant signaling rejected', e && e.code === 'not_participant', JSON.stringify(e));
    check('non-participant offer NOT relayed', !(await strangerOffer));

    // Wrong direction: receiver may not send an offer.
    const callerOfferP = waitFor(caller, 'call:offer', 2500, (p) => p.from === RECEIVER_ID);
    receiver3.emit('call:offer', { callId, sdp: FAKE_SDP });
    const wrongDir = await callerOfferP;
    check('receiver->offer blocked (direction check)', !wrongDir);

    // Oversized SDP rejected.
    const bigP = waitFor(caller, 'call:offer', 2500, (p) => p.sdp && p.sdp.sdp && p.sdp.sdp.length > 200000);
    caller.emit('call:offer', { callId, sdp: { type: 'offer', sdp: 'x'.repeat(300000) } });
    check('oversized SDP not relayed', !(await bigP));

    // Unknown call id is silently ignored (no crash, no relay).
    const ghostP = waitFor(caller, 'call:error', 2000);
    caller.emit('call:offer', { callId: 'aaaaaaaaaaaaaaaaaaaaaaaa', sdp: FAKE_SDP });
    check('unknown callId ignored without error event', !(await ghostP));
    stranger.close();
  }

  // -------------------------------------------------------------------------
  // 7. End call + probe after end
  // -------------------------------------------------------------------------
  console.log('\n-- call teardown --');
  {
    const callerEndP = waitFor(caller, 'call:end', 4000, (p) => p.callId === callId);
    const receiverEndP = waitFor(receiver3, 'call:end', 4000, (p) => p.callId === callId);
    caller.emit('call:end', { callId });
    const [ce, re] = await Promise.all([callerEndP, receiverEndP]);
    check('call:end delivered to both participants', !!ce && !!re);

    const probeP = waitFor(caller, 'call:probe:result', 4000);
    caller.emit('call:probe', { callId });
    const probe = await probeP;
    check('probe reports call inactive after end', probe && probe.active === false, JSON.stringify(probe));

    // Signaling after terminal state must be dropped.
    const lateP = waitFor(receiver3, 'call:ice-candidate', 2000);
    caller.emit('call:ice-candidate', { callId, candidate: FAKE_CANDIDATE });
    check('post-end signaling dropped', !(await lateP));
  }

  // -------------------------------------------------------------------------
  // 8. Busy: second call while one is active
  // -------------------------------------------------------------------------
  console.log('\n-- busy --');
  {
    const inc1 = waitFor(receiver3, 'call:incoming', 5000);
    const call1 = waitFor(caller, 'call:calling', 5000);
    caller.emit('call:initiate', { receiverId: RECEIVER_ID, callType: 'video' });
    const [incoming1, calling1] = await Promise.all([inc1, call1]);
    const activeCallId = (calling1 && calling1.callId) || (incoming1 && incoming1.callId);
    check('second call established', !!activeCallId, String(activeCallId));

    // Third user tries to call the receiver who is already in a call.
    const busyCaller = connect(STRANGER_ID, { session: 'busy-caller' });
    await onceConnected(busyCaller).catch(() => null);
    const errP = waitFor(busyCaller, 'call:error', 4000);
    busyCaller.emit('call:initiate', { receiverId: RECEIVER_ID, callType: 'voice' });
    const e = await errP;
    check('busy receiver rejected', e && e.code === 'receiver_busy', JSON.stringify(e));

    // Also: the original caller cannot start a second call while still busy.
    const errP2 = waitFor(caller, 'call:error', 4000);
    caller.emit('call:initiate', { receiverId: STRANGER_ID, callType: 'voice' });
    const e2 = await errP2;
    check('caller already in a call rejected', e2 && e2.code === 'caller_busy', JSON.stringify(e2));

    // Cleanup: receiver declines the ringing video call.
    const callerRejectP = waitFor(caller, 'call:reject', 4000, (p) => p.callId === activeCallId);
    receiver3.emit('call:reject', { callId: activeCallId });
    const cr = await callerRejectP;
    check('reject delivered to caller', !!cr);
    busyCaller.close();
  }

  // -------------------------------------------------------------------------
  caller.close();
  receiver3.close();

  console.log(`\n=== ${results.length - failures}/${results.length} passed, ${failures} failed ===`);
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
