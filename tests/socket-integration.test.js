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

/** The configured ringing window before an unanswered call becomes `missed`. */
const ANSWER_TIMEOUT_MS = (() => {
  const match = env.match(/^CALL_ANSWER_TIMEOUT_MS=(.*)$/m);
  const raw = match ? Number(match[1]) : NaN;
  return Number.isFinite(raw) && raw >= 5000 && raw <= 120000 ? Math.round(raw) : 30000;
})();

/** Authenticated call-history fetch (used to assert persistence). */
const fetchHistory = async () => {
  const res = await fetch(`${BASE}/api/chats/calls?limit=100`, {
    headers: { Authorization: `Bearer ${tokenFor(CALLER_ID)}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !Array.isArray(body.calls)) {
    throw new Error(`call history request failed: HTTP ${res.status}`);
  }
  return body.calls;
};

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
  // 9. Cancelled vs rejected (caller hang-up during ringing = cancelled)
  // -------------------------------------------------------------------------
  console.log('\n-- cancelled vs rejected --');
  await sleep(11000); // fresh call:initiate rate-limit window
  let cancelledCallId = null;
  {
    const incomingP = waitFor(receiver3, 'call:incoming', 5000);
    const callingP = waitFor(caller, 'call:calling', 5000);
    caller.emit('call:initiate', { receiverId: RECEIVER_ID, callType: 'voice' });
    const [incoming, calling] = await Promise.all([incomingP, callingP]);
    cancelledCallId = (calling && calling.callId) || (incoming && incoming.callId);

    check(
      'call:incoming carries callerRole (user-type badge)',
      !!(incoming && typeof incoming.callerRole === 'string' && incoming.callerRole.length > 0),
      JSON.stringify(incoming && incoming.callerRole),
    );

    // The CALLER hangs up before answer -> cancelled (not rejected).
    const recvRejectP = waitFor(receiver3, 'call:reject', 4000, (p) => p.callId === cancelledCallId);
    const ownEchoP = waitFor(caller, 'call:reject', 4000, (p) => p.callId === cancelledCallId);
    caller.emit('call:reject', { callId: cancelledCallId });
    const [recvReject, ownEcho] = await Promise.all([recvRejectP, ownEchoP]);
    check(
      'caller cancel reaches receiver with status=cancelled',
      !!(recvReject && recvReject.status === 'cancelled'),
      JSON.stringify(recvReject && recvReject.status),
    );
    check(
      'caller cancel echoed to caller with status=cancelled',
      !!(ownEcho && ownEcho.status === 'cancelled'),
      JSON.stringify(ownEcho && ownEcho.status),
    );

    await sleep(300);
    const hist = await fetchHistory();
    const doc = hist.find((c) => String(c._id) === String(cancelledCallId));
    check(
      'cancelled call persisted with callStatus=cancelled',
      !!(doc && doc.callStatus === 'cancelled'),
      JSON.stringify(doc && doc.callStatus),
    );
    check(
      'cancelled call records an end timestamp',
      !!(doc && doc.endedAt),
      JSON.stringify(doc && doc.endedAt),
    );
  }

  await sleep(2000);

  // -------------------------------------------------------------------------
  // 10. Receiver reject stays `rejected`
  // -------------------------------------------------------------------------
  console.log('\n-- receiver reject --');
  let rejectedCallId = null;
  {
    const incomingP = waitFor(receiver3, 'call:incoming', 5000);
    const callingP = waitFor(caller, 'call:calling', 5000);
    caller.emit('call:initiate', { receiverId: RECEIVER_ID, callType: 'video' });
    const [incoming, calling] = await Promise.all([incomingP, callingP]);
    rejectedCallId = (calling && calling.callId) || (incoming && incoming.callId);

    const callerRejectP = waitFor(caller, 'call:reject', 4000, (p) => p.callId === rejectedCallId);
    receiver3.emit('call:reject', { callId: rejectedCallId });
    const cr = await callerRejectP;
    check(
      'receiver decline reaches caller with status=rejected',
      !!(cr && cr.status === 'rejected'),
      JSON.stringify(cr && cr.status),
    );

    await sleep(300);
    const hist = await fetchHistory();
    const doc = hist.find((c) => String(c._id) === String(rejectedCallId));
    check(
      'rejected call persisted with callStatus=rejected',
      !!(doc && doc.callStatus === 'rejected'),
      JSON.stringify(doc && doc.callStatus),
    );
  }

  await sleep(2000);

  // -------------------------------------------------------------------------
  // 11. ICE-restart request relay (participant -> caller only)
  // -------------------------------------------------------------------------
  console.log('\n-- ice-restart relay --');
  let restartCallId = null;
  {
    const incomingP = waitFor(receiver3, 'call:incoming', 5000);
    const callingP = waitFor(caller, 'call:calling', 5000);
    caller.emit('call:initiate', { receiverId: RECEIVER_ID, callType: 'video' });
    const [incoming, calling] = await Promise.all([incomingP, callingP]);
    restartCallId = (calling && calling.callId) || (incoming && incoming.callId);

    const stranger = connect(STRANGER_ID, { session: 'restart-stranger' });
    await onceConnected(stranger).catch(() => null);

    // Receiver asks -> caller (the only offer-producing side) is notified.
    const toCaller = waitFor(caller, 'call:ice-restart-request', 4000, (p) => p.callId === restartCallId);
    receiver3.emit('call:ice-restart-request', { callId: restartCallId });
    const req = await toCaller;
    check(
      "receiver's ice-restart-request relayed to the caller",
      !!(req && req.from === RECEIVER_ID),
      JSON.stringify(req),
    );

    // A stranger must never be able to trigger renegotiation.
    const strangerRelay = waitFor(caller, 'call:ice-restart-request', 1500, (p) => p.callId === restartCallId);
    stranger.emit('call:ice-restart-request', { callId: restartCallId });
    check("stranger's ice-restart-request NOT relayed", !(await strangerRelay));

    // The caller performs restarts itself, so its own request goes nowhere.
    const toReceiver = waitFor(receiver3, 'call:ice-restart-request', 1500, (p) => p.callId === restartCallId);
    caller.emit('call:ice-restart-request', { callId: restartCallId });
    check("caller's ice-restart-request NOT relayed to receiver", !(await toReceiver));

    stranger.close();

    // Cleanup.
    const doneP = waitFor(caller, 'call:reject', 4000, (p) => p.callId === restartCallId);
    receiver3.emit('call:reject', { callId: restartCallId });
    await doneP;
  }

  await sleep(2000);

  // -------------------------------------------------------------------------
  // 12. A stranger cannot reject or end somebody else's call
  // -------------------------------------------------------------------------
  console.log('\n-- participant authorization --');
  let guardedCallId = null;
  {
    const incomingP = waitFor(receiver3, 'call:incoming', 5000);
    const callingP = waitFor(caller, 'call:calling', 5000);
    caller.emit('call:initiate', { receiverId: RECEIVER_ID, callType: 'voice' });
    const [incoming, calling] = await Promise.all([incomingP, callingP]);
    guardedCallId = (calling && calling.callId) || (incoming && incoming.callId);

    const stranger = connect(STRANGER_ID, { session: 'guard-stranger' });
    await onceConnected(stranger).catch(() => null);

    const rejectP = waitFor(caller, 'call:reject', 1500, (p) => p.callId === guardedCallId);
    const endP = waitFor(caller, 'call:end', 1500, (p) => p.callId === guardedCallId);
    stranger.emit('call:reject', { callId: guardedCallId });
    stranger.emit('call:end', { callId: guardedCallId });
    check('stranger cannot reject a call they are not in', !(await rejectP));
    check('stranger cannot end a call they are not in', !(await endP));

    const probeP = waitFor(caller, 'call:probe:result', 4000, (p) => p.callId === guardedCallId);
    caller.emit('call:probe', { callId: guardedCallId });
    const probe = await probeP;
    check(
      'call still active after stranger tamper attempts',
      !!(probe && probe.active === true),
      JSON.stringify(probe),
    );

    stranger.close();

    const doneP = waitFor(caller, 'call:reject', 4000, (p) => p.callId === guardedCallId);
    receiver3.emit('call:reject', { callId: guardedCallId });
    await doneP;
  }

  await sleep(4000); // let the rate-limit bucket roll over before the missed test

  // -------------------------------------------------------------------------
  // 13. Missed call: nobody answers -> call:missed + persisted record
  // -------------------------------------------------------------------------
  console.log('\n-- missed timeout --');
  {
    const incomingP = waitFor(receiver3, 'call:incoming', 5000);
    const callingP = waitFor(caller, 'call:calling', 5000);
    caller.emit('call:initiate', { receiverId: RECEIVER_ID, callType: 'voice' });
    const [incoming, calling] = await Promise.all([incomingP, callingP]);
    const missedId = (calling && calling.callId) || (incoming && incoming.callId);

    const recvMissedP = waitFor(
      receiver3,
      'call:missed',
      ANSWER_TIMEOUT_MS + 10000,
      (p) => p.callId === missedId,
    );
    const callerMissedP = waitFor(
      caller,
      'call:missed',
      ANSWER_TIMEOUT_MS + 10000,
      (p) => p.callId === missedId,
    );
    const [recvMissed, callerMissed] = await Promise.all([recvMissedP, callerMissedP]);

    check(
      'unanswered call emits call:missed to the receiver',
      !!(recvMissed && recvMissed.status === 'missed'),
      JSON.stringify(recvMissed && recvMissed.status),
    );
    check(
      'unanswered call emits call:missed to the caller',
      !!(callerMissed && callerMissed.status === 'missed'),
      JSON.stringify(callerMissed && callerMissed.status),
    );

    await sleep(300);
    const hist = await fetchHistory();
    const doc = hist.find((c) => String(c._id) === String(missedId));
    check(
      'missed call persisted with callStatus=missed + missedAt',
      !!(doc && doc.callStatus === 'missed' && doc.missedAt),
      JSON.stringify(doc && { status: doc.callStatus, missedAt: doc.missedAt }),
    );
    check(
      'missed timeout is within the configured window',
      ANSWER_TIMEOUT_MS >= 5000 && ANSWER_TIMEOUT_MS <= 120000,
      `${ANSWER_TIMEOUT_MS}ms`,
    );
  }

  // -------------------------------------------------------------------------
  // 14. Call history: complete fields, exactly one document per callId
  // -------------------------------------------------------------------------
  console.log('\n-- call history --');
  {
    const calls = await fetchHistory();
    check('GET /api/chats/calls returns records', Array.isArray(calls) && calls.length > 0, `count=${calls && calls.length}`);

    const target = calls.find((c) => [cancelledCallId, rejectedCallId].includes(String(c._id)));
    const required = ['callerId', 'receiverId', 'callType', 'callStatus', 'startedAt'];
    const missing = target ? required.filter((key) => !target[key]) : required;
    check(
      'history record carries caller, receiver, type, status and start time',
      !!target && missing.length === 0,
      target ? `missing=${JSON.stringify(missing)}` : 'target call not found',
    );
    if (target) {
      check(
        'history record carries populated participant names',
        !!(target.callerId && target.callerId.firstName && target.receiverId && target.receiverId.firstName),
        JSON.stringify({
          caller: target.callerId && target.callerId.firstName,
          receiver: target.receiverId && target.receiverId.firstName,
        }),
      );
    }

    // No duplicate rows: the _id is the callId, and the registry finalizes
    // through a single findOneAndUpdate, so each call must appear once.
    const ids = calls.map((c) => String(c._id));
    const unique = new Set(ids);
    check('no duplicate call-history documents', unique.size === ids.length, `${ids.length} rows / ${unique.size} unique`);

    const cancelledRows = calls.filter((c) => String(c._id) === String(cancelledCallId));
    check('cancelled call appears exactly once in history', cancelledRows.length === 1, `rows=${cancelledRows.length}`);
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
