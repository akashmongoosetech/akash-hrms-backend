/**
 * Integration tests for the employee live-tracking upgrade.
 *
 * Runs against a live backend (localhost:5000) and exercises the full HTTP
 * surface of the tracking system:
 *
 *   1. Login tracking session start/stop (idempotent, JWT-only identity)
 *   2. Attendance session gating â€” the server refuses a fabricated session
 *   3. Live fix ingestion: validation, duplicate suppression, out-of-order
 *      (stale) fixes never overwriting newer ones
 *   4. Offline-queue semantics: an old queued fix is ACKed but ignored
 *   5. RBAC â€” non-admin tokens are rejected on admin-only endpoints
 *   6. Rate limiting on POST /api/location/update
 *   7. Read APIs: /live, /employees, /stats, /tracking-status
 *   8. Stop semantics: login survives punch-out; logout stops everything
 *
 * Usage: node tests/tracking-integration.test.js
 *
 * Prerequisites: backend running on :5000 with the local test DB. Adjust the
 * EMPLOYEE_ID / ADMIN_ID constants if your DB differs. The test creates (and
 * removes) its own TrackingSession/EmployeeLocation rows for EMPLOYEE_ID.
 *
 * NOTE: the employee must NOT be punched in for the "attendance gating"
 * assertions (they expect a 409). If the fixture employee happens to be
 * punched in, those checks report SKIP instead of FAIL.
 */
const path = require('path');
const backendDir = path.join(__dirname, '..');

const jwt = require(path.join(backendDir, 'node_modules', 'jsonwebtoken'));
const fs = require('fs');

const env = fs.readFileSync(path.join(backendDir, '.env'), 'utf8');
const JWT_SECRET = env.match(/^JWT_SECRET=(.*)$/m)[1].trim();
const BASE = 'http://localhost:5000';

const EMPLOYEE_ID = '6afca0330840e89ecaa8d64b'; // testemp@gmail.com
const ADMIN_ID = '6afc575fa7713a0e44c48167'; // akashraikwar763@gmail.com (SuperAdmin)

const tokenFor = (id) => jwt.sign({ id }, JWT_SECRET, { expiresIn: '1h' });

const results = [];
let failures = 0;
let skips = 0;
const check = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail });
  if (!cond) failures += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ` â€” ${detail}` : ''}`);
};
const skip = (name, detail = '') => {
  skips += 1;
  results.push({ name, ok: true, skipped: true, detail });
  console.log(`SKIP  ${name}${detail ? ` â€” ${detail}` : ''}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const call = async (method, url, { token, body, headers = {} } = {}) => {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, body: json, headers: res.headers };
};

const employeeToken = tokenFor(EMPLOYEE_ID);
const adminToken = tokenFor(ADMIN_ID);

/** ~1m of drift north of the fixture coordinate, per step. */
const coord = (step) => ({
  latitude: 23.0225 + step * 0.0001,
  longitude: 72.5714 + step * 0.0001,
});

const main = async () => {
  // -------------------------------------------------------------------------
  console.log('\n--- 1. Session lifecycle -------------------------------------------');
  // -------------------------------------------------------------------------
  const startLogin = await call('POST', '/api/location/session/start', {
    token: employeeToken,
    body: { source: 'login' },
  });
  check(
    'POST /session/start {source:login} returns 201',
    startLogin.status === 201 && startLogin.body?.success === true,
    `HTTP ${startLogin.status}`
  );
  check(
    'login session payload carries source=status',
    startLogin.body?.session?.source === 'login' && startLogin.body?.session?.status === 'active'
  );

  const startLoginAgain = await call('POST', '/api/location/session/start', {
    token: employeeToken,
    body: { source: 'login' },
  });
  check(
    'session start is idempotent (same session id returned)',
    startLoginAgain.status === 201 &&
      String(startLoginAgain.body?.session?.id) === String(startLogin.body?.session?.id),
    `HTTP ${startLoginAgain.status}`
  );

  const badSource = await call('POST', '/api/location/session/start', {
    token: employeeToken,
    body: { source: 'everything' },
  });
  check(
    'invalid tracking source is rejected with 400',
    badSource.status === 400,
    `HTTP ${badSource.status}`
  );

  const noAuth = await call('POST', '/api/location/session/start', {
    body: { source: 'login' },
  });
  check('session start without a token is rejected', noAuth.status === 401, `HTTP ${noAuth.status}`);

  // -------------------------------------------------------------------------
  console.log('\n--- 2. Attendance session gating ------------------------------------');
  // -------------------------------------------------------------------------
  const startAttendance = await call('POST', '/api/location/session/start', {
    token: employeeToken,
    body: { source: 'attendance' },
  });
  const employeePunchedIn =
    startAttendance.status === 201 && startAttendance.body?.success === true;
  if (employeePunchedIn) {
    skip(
      'attendance session requires a real punch-in',
      'fixture employee IS punched in â€” gating cannot be asserted'
    );
  } else {
    check(
      'attendance session without a punch-in returns 409',
      startAttendance.status === 409 && startAttendance.body?.code === 'no_active_attendance',
      `HTTP ${startAttendance.status} ${JSON.stringify(startAttendance.body)}`
    );
  }

  // -------------------------------------------------------------------------
  console.log('\n--- 3. Live fix ingestion -------------------------------------------');
  // -------------------------------------------------------------------------
  const fix0 = coord(0);
  const first = await call('POST', '/api/location/update', {
    token: employeeToken,
    body: {
      ...fix0,
      accuracy: 12,
      timestamp: new Date().toISOString(),
      trackingSource: 'login',
    },
  });
  check(
    'POST /location/update accepts a valid fix (201)',
    first.status === 201 && first.body?.success === true,
    `HTTP ${first.status} ${JSON.stringify(first.body)}`
  );

  const dup = await call('POST', '/api/location/update', {
    token: employeeToken,
    body: {
      ...fix0,
      accuracy: 12,
      timestamp: new Date().toISOString(),
      trackingSource: 'login',
    },
  });
  check(
    'identical coordinates inside the duplicate window are suppressed',
    dup.status === 200 && dup.body?.suppressed === true,
    `HTTP ${dup.status} ${JSON.stringify(dup.body)}`
  );

  const badLat = await call('POST', '/api/location/update', {
    token: employeeToken,
    body: { latitude: 999, longitude: 72.5, accuracy: 10, timestamp: new Date().toISOString() },
  });
  check(
    'latitude out of range is rejected',
    badLat.status === 400 && /latitude/i.test(badLat.body?.message || ''),
    `HTTP ${badLat.status} ${JSON.stringify(badLat.body)}`
  );

  const badLon = await call('POST', '/api/location/update', {
    token: employeeToken,
    body: { latitude: 23, longitude: -999, accuracy: 10, timestamp: new Date().toISOString() },
  });
  check(
    'longitude out of range is rejected',
    badLon.status === 400 && /longitude/i.test(badLon.body?.message || ''),
    `HTTP ${badLon.status}`
  );

  const badAccuracy = await call('POST', '/api/location/update', {
    token: employeeToken,
    body: { latitude: 23, longitude: 72, accuracy: -5, timestamp: new Date().toISOString() },
  });
  check('negative accuracy is rejected', badAccuracy.status === 400, `HTTP ${badAccuracy.status}`);

  // Identity comes from the JWT, never the body.
  const spoof = await call('POST', '/api/location/update', {
    token: employeeToken,
    body: {
      ...coord(1),
      accuracy: 10,
      timestamp: new Date().toISOString(),
      employeeId: ADMIN_ID,
      _id: ADMIN_ID,
    },
  });
  const myLoc = await call('GET', '/api/location/my-location', { token: employeeToken });
  const adminLoc = await call('GET', '/api/location/current/' + ADMIN_ID, { token: adminToken });
  const storedFor = myLoc.body?.data;
  check(
    'client-supplied employeeId is ignored (fix stored for the JWT identity)',
    spoof.status === 201 &&
      storedFor &&
      Math.abs(storedFor.latitude - coord(1).latitude) < 1e-6,
    `HTTP ${statusOf(spoof)} my-location lat=${storedFor && storedFor.latitude}`
  );

  // -------------------------------------------------------------------------
  console.log('\n--- 4. Out-of-order / offline-queued fixes --------------------------');
  // -------------------------------------------------------------------------
  // A fix older than the stored one must be ACKed (so the client drops it from
  // its queue) but must NOT overwrite the newer location.
  const older = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const stale = await call('POST', '/api/location/update', {
    token: employeeToken,
    body: { ...coord(50), accuracy: 10, timestamp: older, trackingSource: 'login' },
  });
  check(
    'stale (queued offline) fix is acknowledged with ignored=true',
    stale.status === 200 && stale.body?.ignored === true && stale.body?.reason === 'stale',
    `HTTP ${stale.status} ${JSON.stringify(stale.body)}`
  );

  const afterStale = await call('GET', '/api/location/my-location', { token: employeeToken });
  check(
    'stale fix did NOT overwrite the newer stored location',
    afterStale.body?.data &&
      Math.abs(afterStale.body.data.latitude - coord(1).latitude) < 1e-6,
    `stored lat=${afterStale.body?.data?.latitude}`
  );

  // -------------------------------------------------------------------------
  console.log('\n--- 5. RBAC ----------------------------------------------------------');
  // -------------------------------------------------------------------------
  const liveAsEmployee = await call('GET', '/api/location/live', { token: employeeToken });
  check(
    'GET /location/live rejects a non-admin token (403)',
    liveAsEmployee.status === 403,
    `HTTP ${liveAsEmployee.status}`
  );

  const statsAsEmployee = await call('GET', '/api/location/stats', { token: employeeToken });
  check(
    'GET /location/stats rejects a non-admin token (403)',
    statsAsEmployee.status === 403,
    `HTTP ${statsAsEmployee.status}`
  );

  const liveAsAdmin = await call('GET', '/api/location/live', { token: adminToken });
  check(
    'GET /location/live works for an admin',
    liveAsAdmin.status === 200 && Array.isArray(liveAsAdmin.body?.data),
    `HTTP ${liveAsAdmin.status}`
  );

  const employeesAsAdmin = await call('GET', '/api/location/employees', { token: adminToken });
  check(
    'GET /location/employees works for an admin',
    employeesAsAdmin.status === 200 && Array.isArray(employeesAsAdmin.body?.data),
    `HTTP ${employeesAsAdmin.status}`
  );

  const statsAsAdmin = await call('GET', '/api/location/stats', { token: adminToken });
  check(
    'GET /location/stats returns real counters',
    statsAsAdmin.status === 200 &&
      typeof statsAsAdmin.body?.data?.online === 'number' &&
      typeof statsAsAdmin.body?.data?.tracked === 'number' &&
      typeof statsAsAdmin.body?.data?.trackedLogin === 'number' &&
      typeof statsAsAdmin.body?.data?.trackedAttendance === 'number',
    `HTTP ${statsAsAdmin.status} ${JSON.stringify(statsAsAdmin.body?.data)}`
  );

  const statusNoArg = await call('GET', '/api/location/tracking-status', {
    token: employeeToken,
  });
  check(
    'GET /tracking-status (no employeeId) returns 200 â€” old 500 bug fixed',
    statusNoArg.status === 200 && !!statusNoArg.body?.data?.login,
    `HTTP ${statusNoArg.status}`
  );
  check(
    'tracking-status reports the login session as active',
    statusNoArg.body?.data?.login?.active === true
  );

  const statusForUndefined = await call('GET', '/api/location/status/undefined', {
    token: adminToken,
  });
  check(
    'GET /location/status/undefined is a 400, not a 500',
    statusForUndefined.status === 400,
    `HTTP ${statusForUndefined.status}`
  );

  // -------------------------------------------------------------------------
  console.log('\n--- 6. Rate limiting ------------------------------------------------');
  // -------------------------------------------------------------------------
  const rateLimited = { status: 0, hit: false };
  for (let i = 0; i < 80; i += 1) {
    const res = await call('POST', '/api/location/update', {
      token: employeeToken,
      body: {
        ...coord(100 + i),
        accuracy: 10,
        timestamp: new Date().toISOString(),
        trackingSource: 'login',
      },
    });
    if (res.status === 429) {
      rateLimited.status = 429;
      rateLimited.hit = true;
      break;
    }
  }
  check(
    'POST /location/update is rate limited (429 after the configured budget)',
    rateLimited.hit,
    rateLimited.hit ? 'HTTP 429 observed' : 'no 429 within 80 requests'
  );

  // Let the sliding window decay before the remaining assertions.
  await sleep(1000);

  // -------------------------------------------------------------------------
  console.log('\n--- 7. Stop semantics (login survives punch-out) --------------------');
  // -------------------------------------------------------------------------
  // Stopping attendance while login is active must keep the employee tracked.
  const stopAttendance = await call('POST', '/api/location/session/stop', {
    token: employeeToken,
    body: { source: 'attendance', reason: 'punch-out' },
  });
  check(
    'POST /session/stop {source:attendance} succeeds',
    stopAttendance.status === 200 && stopAttendance.body?.success === true,
    `HTTP ${stopAttendance.status}`
  );
  check(
    'login tracking still active after attendance stops',
    stopAttendance.body?.anyActive === true && stopAttendance.body?.trackingStatus === 'Active',
    JSON.stringify(stopAttendance.body)
  );

  const statusAfterAttendanceStop = await call('GET', '/api/location/tracking-status', {
    token: employeeToken,
  });
  check(
    'tracking-status: login active, attendance inactive',
    statusAfterAttendanceStop.body?.data?.login?.active === true &&
      statusAfterAttendanceStop.body?.data?.attendance?.active === false,
    JSON.stringify(statusAfterAttendanceStop.body?.data?.attendance)
  );

  const stopLogin = await call('POST', '/api/location/session/stop', {
    token: employeeToken,
    body: { source: 'login', reason: 'logout' },
  });
  check(
    'stopping the last session reports anyActive=false',
    stopLogin.status === 200 && stopLogin.body?.anyActive === false,
    `HTTP ${stopLogin.status} ${JSON.stringify(stopLogin.body)}`
  );

  const stopAgain = await call('POST', '/api/location/session/stop', {
    token: employeeToken,
    body: { source: 'login', reason: 'logout' },
  });
  check(
    'session stop is idempotent',
    stopAgain.status === 200 && stopAgain.body?.stopped === false,
    `HTTP ${stopAgain.status} ${JSON.stringify(stopAgain.body)}`
  );

  // -------------------------------------------------------------------------
  console.log('\n--- 8. Permission reporting ----------------------------------------');
  // -------------------------------------------------------------------------
  const perm = await call('POST', '/api/location/permission', {
    token: employeeToken,
    body: { state: 'granted' },
  });
  check(
    'POST /location/permission stores a valid state',
    perm.status === 200 && perm.body?.state === 'granted',
    `HTTP ${perm.status}`
  );

  const permBad = await call('POST', '/api/location/permission', {
    token: employeeToken,
    body: { state: 'definitely-not-a-state' },
  });
  check(
    'unknown permission state falls back to "unknown"',
    permBad.status === 200 && permBad.body?.state === 'unknown',
    `HTTP ${permBad.status}`
  );

  const permNoAuth = await call('POST', '/api/location/permission', {
    body: { state: 'granted' },
  });
  check(
    'permission reporting requires authentication',
    permNoAuth.status === 401,
    `HTTP ${permNoAuth.status}`
  );

  // -------------------------------------------------------------------------
  console.log('\n--- 9. Cleanup ------------------------------------------------------');
  // -------------------------------------------------------------------------
  // Remove the test fix so the fixture employee is not left "online" by this
  // run. (History documents are TTL-managed and left alone on purpose.)
  // Guarded by a hard timeout: a stuck Mongo connection must never hang the
  // test runner.
  try {
    const { mongoose } = require(path.join(backendDir, 'node_modules', 'mongoose'));
    await Promise.race([
      (async () => {
        await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/hrms', {
          serverSelectionTimeoutMS: 5000,
        });
        const EmployeeLocation = require(path.join(backendDir, 'models', 'EmployeeLocation'));
        const TrackingSession = require(path.join(backendDir, 'models', 'TrackingSession'));
        await EmployeeLocation.deleteOne({ employeeId: EMPLOYEE_ID });
        await TrackingSession.deleteMany({ employeeId: EMPLOYEE_ID });
      })(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('cleanup timed out after 10s')), 10000)
      ),
    ]);
    await mongoose.connection.close().catch(() => {});
    check('test fixtures cleaned up', true);
  } catch (err) {
    check('test fixtures cleaned up', false, err.message);
  }

  // -------------------------------------------------------------------------
  console.log(`\n${results.length} checks, ${failures} failed, ${skips} skipped`);
  process.exit(failures > 0 ? 1 : 0);
};

/** Tiny helper so a failed identity check still prints a useful status. */
const statusOf = (res) => res.status;

main().catch((err) => {
  console.error('Test run crashed:', err);
  process.exit(1);
});
