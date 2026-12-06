const Location = require('../models/Location');
const EmployeeLocation = require('../models/EmployeeLocation');
const TrackingSession = require('../models/TrackingSession');
const GeoFence = require('../models/GeoFence');
const GeoFenceAlert = require('../models/GeoFenceAlert');

/**
 * Shared tracking engine: configuration, history sampling/buffering, geofence
 * checks, socket fan-out and online/offline bookkeeping.
 *
 * Both `locationController` (live fixes) and `attendanceController` (punch
 * coordinates) go through this module so there is exactly one implementation
 * of "a location arrived".
 */

// ---------------------------------------------------------------------------
// Configuration (all overridable through .env — see .env.example)
// ---------------------------------------------------------------------------
const numberFromEnv = (name, fallback, { min = 0 } = {}) => {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw < min) return fallback;
  return raw;
};

const CONFIG = {
  // A fix older than this (relative to now) is considered stale → offline.
  freshnessThresholdMs: numberFromEnv('LOCATION_FRESHNESS_THRESHOLD_MS', 120000),

  // Duplicate suppression: identical coordinates inside this window are dropped.
  duplicateWindowMs: numberFromEnv('LOCATION_DUPLICATE_WINDOW_MS', 3000),

  // History sampling: write a history point when the employee moved this far…
  historyMinDistanceM: numberFromEnv('LOCATION_HISTORY_MIN_DISTANCE_M', 20, { min: 1 }),

  // …or this much time passed since the previous history point.
  historyMinIntervalMs: numberFromEnv('LOCATION_HISTORY_MIN_INTERVAL_MS', 60000, { min: 1000 }),

  // History writes are buffered and flushed in one bulkWrite.
  historyFlushMs: numberFromEnv('LOCATION_HISTORY_FLUSH_MS', 10000, { min: 500 }),
  historyFlushMax: Math.max(10, numberFromEnv('LOCATION_HISTORY_FLUSH_MAX', 100, { min: 10 })),

  // Minimum gap between socket emissions for the same employee.
  emitThrottleMs: numberFromEnv('LOCATION_EMIT_THROTTLE_MS', 5000, { min: 0 }),

  // Geofence definitions are cached for this long instead of being re-read on
  // every fix (they change rarely and sit on the write path).
  geofenceCacheMs: numberFromEnv('LOCATION_GEOFENCE_CACHE_MS', 60000, { min: 1000 }),
};

/** Haversine distance in metres. */
const calculateDistance = (lat1, lon1, lat2, lon2) => {
  const R = 6371e3; // Earth's radius in meters
  const φ1 = (lat1 * Math.PI) / 180;
  const φ2 = (lat2 * Math.PI) / 180;
  const Δφ = ((lat2 - lat1) * Math.PI) / 180;
  const Δλ = ((lon2 - lon1) * Math.PI) / 180;

  const a =
    Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
    Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c; // Distance in meters
};

// ---------------------------------------------------------------------------
// Validation helpers (shared with the controller)
// ---------------------------------------------------------------------------
const validateLatitude = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num) || num < -90 || num > 90) {
    throw new Error('Invalid latitude. Must be between -90 and 90.');
  }
  return num;
};

const validateLongitude = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num) || num < -180 || num > 180) {
    throw new Error('Invalid longitude. Must be between -180 and 180.');
  }
  return num;
};

const validateAccuracy = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error('Invalid accuracy. Must be a non-negative number.');
  }
  return num;
};

/**
 * Parse a device timestamp. Missing → server time. Invalid → error.
 * More than `futureToleranceMs` in the future (clock skew) → server time, so a
 * device with a wrong clock can never lock newer fixes out forever.
 */
const FUTURE_TOLERANCE_MS = 60 * 1000;
const validateTimestamp = (value) => {
  if (!value) return new Date();
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error('Invalid timestamp.');
  }
  if (parsed.getTime() - Date.now() > FUTURE_TOLERANCE_MS) {
    return new Date();
  }
  return parsed;
};

// ---------------------------------------------------------------------------
// Online / offline bookkeeping + socket fan-out
// ---------------------------------------------------------------------------
// Employees whose latest accepted fix is fresh enough to be called "online".
// In-memory on purpose: it only drives *transition* events, and the canonical
// online state is always recomputed from the stored timestamp at read time.
const onlineEmployees = new Set();
// Per-employee throttle so a burst of fixes cannot flood the admin room.
const lastEmitAt = new Map();

const getIo = (ctx) => {
  if (!ctx) return null;
  // Accept either the Express app or a request (`req.app.get('io')`).
  // Note: `req.get` is the header getter, so the request must never be used
  // directly as the app.
  const app = ctx.app ? ctx.app : ctx;
  return typeof app.get === 'function' ? app.get('io') : null;
};

/**
 * Emit `tracking:location:update` to the admin room, throttled per employee.
 * Returns true when the event was actually sent.
 */
const emitLocationUpdate = (app, payload) => {
  const io = getIo(app);
  if (!io) return false;

  const key = String(payload.employeeId);
  const now = Date.now();
  const last = lastEmitAt.get(key) || 0;
  if (now - last < CONFIG.emitThrottleMs) return false;
  lastEmitAt.set(key, now);

  io.to('tracking-admins').emit('tracking:location:update', payload);
  return true;
};

/** Force-emit (bypasses the throttle) — used for status transitions. */
const emitTrackingEvent = (app, event, payload) => {
  const io = getIo(app);
  if (!io) return false;
  io.to('tracking-admins').emit(event, payload);
  return true;
};

/**
 * Record an offline→online transition (idempotent).
 * @returns {boolean} true when a transition happened.
 */
const markOnline = (employeeId) => {
  const key = String(employeeId);
  if (onlineEmployees.has(key)) return false;
  onlineEmployees.add(key);
  return true;
};

/**
 * Record an online→offline transition (idempotent).
 * @returns {boolean} true when a transition happened.
 */
const markOffline = (employeeId) => {
  const key = String(employeeId);
  if (!onlineEmployees.has(key)) return false;
  onlineEmployees.delete(key);
  return true;
};

const isMarkedOnline = (employeeId) => onlineEmployees.has(String(employeeId));

/**
 * Force an employee offline (session stopped, punch-out with no login
 * tracking, logout). Emits `tracking:employee:offline` exactly once.
 */
const forceOffline = (app, employeeId, reason) => {
  if (!markOffline(employeeId)) return false;
  emitTrackingEvent(app, 'tracking:employee:offline', {
    employeeId: String(employeeId),
    reason: reason || 'stopped',
    timestamp: new Date().toISOString(),
  });
  return true;
};

/**
 * Periodically re-check every employee considered online and demote the ones
 * whose latest fix is older than the freshness threshold. Called by the
 * interval registered in server.js.
 * @returns {Promise<string[]>} employee ids that just went offline.
 */
const sweepStaleEmployees = async (app) => {
  const wentOffline = [];
  if (onlineEmployees.size === 0) return wentOffline;

  const cutoff = new Date(Date.now() - CONFIG.freshnessThresholdMs);
  const ids = Array.from(onlineEmployees);

  let staleIds = [];
  try {
    const stale = await EmployeeLocation.find({
      employeeId: { $in: ids },
      timestamp: { $lt: cutoff },
    })
      .select('employeeId')
      .lean();
    staleIds = stale.map((doc) => String(doc.employeeId));
  } catch (err) {
    console.error('Tracking sweep failed:', err.message);
    return wentOffline;
  }

  for (const id of staleIds) {
    if (forceOffline(app, id, 'stale')) wentOffline.push(id);
  }
  return wentOffline;
};

// ---------------------------------------------------------------------------
// History buffering (batched writes)
// ---------------------------------------------------------------------------
/** employeeId -> { latitude, longitude, timestamp } of the last history point. */
const lastHistoryPoint = new Map();
/** Buffered history documents awaiting a bulkWrite. */
let historyBuffer = [];
let flushTimer = null;
let flushInFlight = Promise.resolve();

const flushHistory = async () => {
  if (historyBuffer.length === 0) return null;
  const batch = historyBuffer;
  historyBuffer = [];

  // Serialise flushes so two timers can never overlap a bulkWrite.
  flushInFlight = flushInFlight.then(async () => {
    try {
      await Location.appendHistoryBulk(batch);
    } catch (err) {
      // A failed history batch is logged, not fatal: the latest location is
      // already stored and the live map is unaffected.
      console.error('Location history flush failed:', err.message);
    }
  });
  await flushInFlight;
  return batch.length;
};

const scheduleFlush = () => {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushHistory();
  }, CONFIG.historyFlushMs);
  if (typeof flushTimer.unref === 'function') flushTimer.unref();
};

/**
 * Decide whether this fix deserves a history point and queue it when it does.
 * @returns {Promise<boolean>} true when a history point was queued.
 */
const queueHistoryPoint = async (employeeId, data) => {
  const key = String(employeeId);
  const previous = lastHistoryPoint.get(key);

  let shouldWrite = false;
  if (!previous) {
    shouldWrite = true;
  } else {
    const distance = calculateDistance(
      previous.latitude,
      previous.longitude,
      data.latitude,
      data.longitude
    );
    const ageMs = new Date(data.timestamp).getTime() - new Date(previous.timestamp).getTime();
    shouldWrite = distance >= CONFIG.historyMinDistanceM || ageMs >= CONFIG.historyMinIntervalMs;
  }

  if (!shouldWrite) return false;

  lastHistoryPoint.set(key, {
    latitude: data.latitude,
    longitude: data.longitude,
    timestamp: data.timestamp,
  });

  historyBuffer.push({
    employeeId,
    latitude: data.latitude,
    longitude: data.longitude,
    accuracy: data.accuracy,
    altitude: data.altitude ?? null,
    heading: data.heading ?? null,
    speed: data.speed ?? null,
    address: data.address || '',
    deviceInfo: data.deviceInfo || {},
    timestamp: new Date(data.timestamp),
    trackingSource: data.trackingSource || 'login',
    attendanceSessionId: data.attendanceSessionId || null,
    sessionId: data.sessionId || null,
    trackingStatus: data.trackingStatus || 'Active',
  });

  if (historyBuffer.length >= CONFIG.historyFlushMax) {
    await flushHistory();
  } else {
    scheduleFlush();
  }
  return true;
};

/** Seed the sampler with the newest stored history point (first fix after restart). */
const seedHistoryPoint = async (employeeId) => {
  const key = String(employeeId);
  if (lastHistoryPoint.has(key)) return;
  try {
    const latest = await Location.findOne({ employeeId })
      .select('latitude longitude timestamp')
      .sort({ timestamp: -1 })
      .lean();
    if (latest) {
      lastHistoryPoint.set(key, {
        latitude: latest.latitude,
        longitude: latest.longitude,
        timestamp: latest.timestamp,
      });
    }
  } catch (err) {
    console.error('Failed to seed history sampler:', err.message);
  }
};

/** Flush immediately (used on shutdown / before reads that need full history). */
const flushHistoryNow = flushHistory;

/** Test hook: forget per-employee sampling state. */
const resetTrackingState = () => {
  lastHistoryPoint.clear();
  historyBuffer = [];
  onlineEmployees.clear();
  lastEmitAt.clear();
};

// ---------------------------------------------------------------------------
// Geofences (cached read + in-memory enter/exit state)
// ---------------------------------------------------------------------------
let fenceCache = { fetchedAt: 0, fences: [] };
/** `${employeeId}_${fenceId}` -> boolean (was inside) */
const geofenceStatus = new Map();

const getActiveFences = async () => {
  const now = Date.now();
  if (now - fenceCache.fetchedAt < CONFIG.geofenceCacheMs && fenceCache.fetchedAt !== 0) {
    return fenceCache.fences;
  }
  try {
    const fences = await GeoFence.find({ isActive: true }).lean();
    fenceCache = { fetchedAt: now, fences };
    return fences;
  } catch (err) {
    console.error('Error loading geofences:', err);
    return fenceCache.fences || [];
  }
};

/**
 * Evaluate geofences for a fix and persist ENTER/EXIT alerts.
 * @returns {Promise<object[]>} created alerts (may be empty).
 */
const checkGeofences = async (employeeId, latitude, longitude) => {
  try {
    const fences = await getActiveFences();
    const alerts = [];

    for (const fence of fences) {
      const distance = calculateDistance(latitude, longitude, fence.centerLatitude, fence.centerLongitude);
      const key = `${employeeId}_${fence._id}`;
      const wasInside = geofenceStatus.get(key) || false;
      const isInside = distance <= fence.radius;

      if (isInside !== wasInside) {
        geofenceStatus.set(key, isInside);
        if ((isInside && fence.alertOnEnter) || (!isInside && fence.alertOnExit)) {
          const alert = await GeoFenceAlert.create({
            employeeId,
            geoFenceId: fence._id,
            geoFenceName: fence.name,
            alertType: isInside ? 'ENTER' : 'EXIT',
            employeeLatitude: latitude,
            employeeLongitude: longitude,
            distance: Math.round(distance),
          });
          alerts.push(alert);
        }
      }
    }

    return alerts;
  } catch (error) {
    console.error('Error checking geofences:', error);
    return [];
  }
};

/** Drop cached fence definitions (called when a fence is created/updated/deleted). */
const invalidateFenceCache = () => {
  fenceCache = { fetchedAt: 0, fences: [] };
};

// ---------------------------------------------------------------------------
// Background maintenance: staleness sweep, idle sessions, one-time backfill
// ---------------------------------------------------------------------------

const SESSION_IDLE_TIMEOUT_MS = numberFromEnv(
  'LOCATION_SESSION_IDLE_TIMEOUT_MS',
  30 * 60 * 1000,
  { min: 60 * 1000 }
);

/**
 * Close tracking sessions that have not received a fix for longer than
 * `LOCATION_SESSION_IDLE_TIMEOUT_MS` (default 30 minutes).
 *
 * Without this a crashed browser tab (no logout, no punch-out) would leave a
 * session open forever and the dashboard would count a ghost as "tracked".
 *
 * The stored location is left untouched: freshness of the map marker is
 * decided solely by the fix timestamp at read time.
 *
 * @param {object} [ctx] Express app or request (for socket fan-out).
 * @returns {Promise<object[]>} closed sessions ({ employeeId, source }).
 */
const closeIdleSessions = async (ctx) => {
  const cutoff = new Date(Date.now() - SESSION_IDLE_TIMEOUT_MS);
  try {
    const idle = await TrackingSession.find({
      status: 'active',
      $or: [{ lastLocationAt: { $lt: cutoff } }, { lastLocationAt: null }],
      startedAt: { $lt: cutoff },
    })
      .select('employeeId source lastLocationAt')
      .lean();

    const closed = [];
    for (const session of idle) {
      const stopped = await TrackingSession.stopActive(
        session.employeeId,
        session.source,
        'server-idle'
      );
      if (stopped) {
        closed.push({
          employeeId: String(session.employeeId),
          source: session.source,
          lastLocationAt: session.lastLocationAt,
        });
      }
    }

    // Employees with no remaining session must stop counting as tracked; if
    // their last fix is already stale they also go offline (once).
    if (closed.length > 0) {
      const ids = [...new Set(closed.map((entry) => entry.employeeId))];
      for (const id of ids) {
        const anyActive = await TrackingSession.hasActiveSession(id);
        if (anyActive) continue;
        const latest = await EmployeeLocation.findOne({ employeeId: id })
          .select('timestamp')
          .lean();
        const stillFresh =
          latest && Date.now() - new Date(latest.timestamp).getTime() < CONFIG.freshnessThresholdMs;
        if (!stillFresh) forceOffline(ctx, id, 'server-idle');
      }
    }

    return closed;
  } catch (err) {
    console.error('Idle tracking session sweep failed:', err.message);
    return [];
  }
};

/**
 * One-time migration: copy the newest legacy `Location` document of every
 * employee into `EmployeeLocation` so the dashboard shows existing data
 * immediately after a deploy instead of an empty map.
 *
 * Runs once per process (flag below) and is idempotent across restarts: it
 * never overwrites an existing `EmployeeLocation` document.
 *
 * @returns {Promise<number>} documents created.
 */
let backfillDone = false;
const backfillLatestLocations = async () => {
  if (backfillDone) return 0;
  backfillDone = true;

  try {
    // Newest history doc per employee (legacy docs predate EmployeeLocation).
    const pipeline = [
      { $sort: { employeeId: 1, timestamp: -1 } },
      { $group: {
          _id: '$employeeId',
          latitude: { $first: '$latitude' },
          longitude: { $first: '$longitude' },
          accuracy: { $first: '$accuracy' },
          altitude: { $first: '$altitude' },
          heading: { $first: '$heading' },
          speed: { $first: '$speed' },
          address: { $first: '$address' },
          deviceInfo: { $first: '$deviceInfo' },
          timestamp: { $first: '$timestamp' },
          trackingStatus: { $first: '$trackingStatus' },
          trackingSource: { $first: '$trackingSource' },
          attendanceSessionId: { $first: '$attendanceSessionId' },
          sessionId: { $first: '$sessionId' },
        } },
      { $project: { _id: 0, employeeId: '$_id', latitude: 1, longitude: 1, accuracy: 1,
          altitude: 1, heading: 1, speed: 1, address: 1, deviceInfo: 1, timestamp: 1,
          trackingStatus: 1, trackingSource: 1, attendanceSessionId: 1, sessionId: 1 } },
    ];

    const latestPerEmployee = await Location.aggregate(pipeline).allowDiskUse(true);
    if (!latestPerEmployee || latestPerEmployee.length === 0) return 0;

    const existing = await EmployeeLocation.find({
      employeeId: { $in: latestPerEmployee.map((doc) => doc.employeeId) },
    })
      .select('employeeId')
      .lean();
    const existingIds = new Set(existing.map((doc) => String(doc.employeeId)));

    const toCreate = latestPerEmployee.filter(
      (doc) => !existingIds.has(String(doc.employeeId))
    );
    if (toCreate.length === 0) return 0;

    await EmployeeLocation.bulkWrite(
      toCreate.map((doc) => ({
        insertOne: {
          document: {
            ...doc,
            // Never mark pre-upgrade data as fresh: the timestamp decides, and
            // these fixes are by definition older than the freshness window.
            trackingStatus: doc.trackingStatus || 'Inactive',
          },
        },
      })),
      { ordered: false }
    );

    console.log(`Location backfill: seeded ${toCreate.length} employee location(s).`);
    return toCreate.length;
  } catch (err) {
    // A failed backfill only delays the dashboard's data by one restart.
    console.error('Location backfill failed:', err.message);
    return 0;
  }
};

/**
 * Start the periodic background maintenance for tracking:
 *  - demote employees whose latest fix went stale,
 *  - close idle tracking sessions,
 *  - flush buffered history.
 *
 * Called once from server.js. The interval is unref'd so it never keeps the
 * process alive on its own.
 *
 * @param {import('express').Express} app
 * @param {number} [intervalMs]
 * @returns {NodeJS.Timeout|null} the interval handle (null when disabled).
 */
const startSweeper = (app, intervalMs = 30000) => {
  const period = Number(intervalMs) > 0 ? Number(intervalMs) : 30000;
  const handle = setInterval(async () => {
    try {
      await sweepStaleEmployees(app);
      await closeIdleSessions(app);
      await flushHistory();
    } catch (err) {
      console.error('Tracking sweeper error:', err.message);
    }
  }, period);
  if (typeof handle.unref === 'function') handle.unref();
  return handle;
};

// ---------------------------------------------------------------------------
// Shared "a location arrived" path
// ---------------------------------------------------------------------------
/**
 * Persist one fix: latest document (timestamp-ordered), sampled history and
 * geofence evaluation, plus the online transition bookkeeping.
 *
 * Used by both the live update endpoint and the punch-in / punch-out paths so
 * all coordinates follow the same rules.
 *
 * @param {string|ObjectId} employeeId
 * @param {object} data Validated fix (latitude/longitude/accuracy/timestamp/...).
 * @returns {Promise<{stored: object, historyQueued: boolean, alerts: object[], becameOnline: boolean}>}
 */
const recordFix = async (employeeId, data) => {
  const stored = await EmployeeLocation.upsertIfNewer(employeeId, data);

  await seedHistoryPoint(employeeId);
  const historyQueued = await queueHistoryPoint(employeeId, data);

  let alerts = [];
  if (historyQueued) {
    alerts = await checkGeofences(employeeId, data.latitude, data.longitude);
  }

  const becameOnline = markOnline(employeeId);

  return { stored, historyQueued, alerts, becameOnline };
};

module.exports = {
  CONFIG,
  calculateDistance,
  validateLatitude,
  validateLongitude,
  validateAccuracy,
  validateTimestamp,
  emitLocationUpdate,
  emitTrackingEvent,
  markOnline,
  markOffline,
  isMarkedOnline,
  forceOffline,
  sweepStaleEmployees,
  queueHistoryPoint,
  seedHistoryPoint,
  recordFix,
  flushHistoryNow,
  resetTrackingState,
  checkGeofences,
  invalidateFenceCache,
  closeIdleSessions,
  backfillLatestLocations,
  startSweeper,
  getIo,
};
