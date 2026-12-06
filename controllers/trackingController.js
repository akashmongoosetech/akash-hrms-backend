const User = require('../models/User');
const Attendance = require('../models/Attendance');
const EmployeeLocation = require('../models/EmployeeLocation');
const TrackingSession = require('../models/TrackingSession');
const trackingService = require('../services/trackingService');

/**
 * Tracking lifecycle endpoints: login/attendance sessions, device permission
 * reporting, the employee's own status and dashboard statistics.
 *
 * Location fixes themselves are handled by `locationController`.
 */

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const SOURCES = ['login', 'attendance'];

const parseSource = (value) => {
  const source = String(value || '').toLowerCase();
  if (!SOURCES.includes(source)) {
    throw new HttpError(400, 'Invalid tracking source. Expected "login" or "attendance".', 'invalid_source');
  }
  return source;
};

/** Start-of-day / end-of-day / YYYY-MM-DD in the server's local timezone. */
const getDayInfo = (input = new Date()) => {
  const start = new Date(input);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  const pad = (n) => String(n).padStart(2, '0');
  const dateKey = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`;
  return { start, end, dateKey };
};

// ---------------------------------------------------------------------------
// POST /api/location/session/start
// ---------------------------------------------------------------------------
/**
 * Starts (or re-opens) a tracking session for the authenticated employee.
 *
 * `login`     — called once per application session, right after login.
 * `attendance`— called after a successful punch-in; requires a live
 *                attendance record, so a client can never fabricate one.
 */
const startSession = async (req, res, next) => {
  try {
    const employeeId = req.user._id;
    const source = parseSource(req.body && req.body.source);

    if (source === 'attendance') {
      const attendance = await Attendance.findOne({
        employeeId,
        status: 'punched-in',
      })
        .sort({ punchInTime: -1 })
        .select('_id punchInTime');

      if (!attendance) {
        throw new HttpError(
          409,
          'No active attendance session. Punch in before starting attendance tracking.',
          'no_active_attendance'
        );
      }

      const session = await TrackingSession.ensureActive(employeeId, 'attendance', {
        attendanceSessionId: attendance._id,
      });
      return res.status(201).json({
        success: true,
        session: serializeSession(session),
        attendance: { id: attendance._id, punchInTime: attendance.punchInTime },
      });
    }

    const session = await TrackingSession.ensureActive(employeeId, 'login');
    return res.status(201).json({ success: true, session: serializeSession(session) });
  } catch (err) {
    return next(err);
  }
};

// ---------------------------------------------------------------------------
// POST /api/location/session/stop
// ---------------------------------------------------------------------------
/**
 * Stops a tracking session. Idempotent: stopping a session that is already
 * closed returns success.
 *
 * When the employee has no session left the admin room is told once that they
 * went offline — but only if their last fix is not still fresh (an employee
 * who punched out while login tracking continues must stay online).
 */
const stopSession = async (req, res, next) => {
  try {
    const employeeId = req.user._id;
    const source = parseSource(req.body && req.body.source);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 32) : 'manual';

    const stopped = await TrackingSession.stopActive(employeeId, source, reason);
    const anyActive = await TrackingSession.hasActiveSession(employeeId);

    if (!anyActive) {
      const latest = await EmployeeLocation.findOne({ employeeId }).select('timestamp').lean();
      const stillFresh =
        latest && Date.now() - new Date(latest.timestamp).getTime() < trackingService.CONFIG.freshnessThresholdMs;
      if (!stillFresh) {
        trackingService.forceOffline(req, employeeId, reason);
      }
    }

    // Mirror the legacy flag so older readers keep working.
    if (!anyActive) {
      await User.findByIdAndUpdate(employeeId, { trackingEnabled: false });
    }

    return res.json({
      success: true,
      stopped: !!stopped,
      anyActive,
      trackingStatus: anyActive ? 'Active' : 'Inactive',
    });
  } catch (err) {
    return next(err);
  }
};

// ---------------------------------------------------------------------------
// POST /api/location/permission
// ---------------------------------------------------------------------------
/** Report the browser's geolocation permission state (never a coordinate). */
const reportPermission = async (req, res, next) => {
  try {
    const employeeId = req.user._id;
    const allowed = ['granted', 'denied', 'prompt', 'unsupported', 'unavailable', 'unknown'];
    const state = allowed.includes(req.body?.state) ? req.body.state : 'unknown';

    await User.findByIdAndUpdate(employeeId, {
      locationPermission: { state, updatedAt: new Date() },
    });

    return res.json({ success: true, state });
  } catch (err) {
    return next(err);
  }
};

// ---------------------------------------------------------------------------
// GET /api/location/tracking-status  (employee's own status)
// ---------------------------------------------------------------------------
const getMyTrackingStatus = async (req, res, next) => {
  try {
    const employeeId = req.user._id;
    const { start, end, dateKey } = getDayInfo();

    const [sessions, attendance, latest, user] = await Promise.all([
      TrackingSession.find({ employeeId, status: 'active' }).lean(),
      Attendance.findOne({
        employeeId,
        $or: [{ dateKey }, { punchInTime: { $gte: start, $lt: end } }],
      })
        .sort({ punchInTime: -1 })
        .lean(),
      EmployeeLocation.findOne({ employeeId })
        .select('latitude longitude accuracy timestamp trackingSource trackingStatus')
        .lean(),
      User.findById(employeeId).select('locationPermission trackingEnabled').lean(),
    ]);

    const login = sessions.find((s) => s.source === 'login') || null;
    const attendanceSession = sessions.find((s) => s.source === 'attendance') || null;
    const isStale = latest
      ? Date.now() - new Date(latest.timestamp).getTime() > trackingService.CONFIG.freshnessThresholdMs
      : true;

    return res.json({
      success: true,
      data: {
        login: login
          ? { active: true, startedAt: login.startedAt, lastLocationAt: login.lastLocationAt }
          : { active: false },
        attendance: attendanceSession
          ? {
              active: true,
              sessionId: attendanceSession.attendanceSessionId,
              startedAt: attendanceSession.startedAt,
              lastLocationAt: attendanceSession.lastLocationAt,
              punchInTime: attendance ? attendance.punchInTime : null,
              punchOutTime: attendance ? attendance.punchOutTime || null : null,
            }
          : {
              active: false,
              punchInTime: attendance ? attendance.punchInTime : null,
              punchOutTime: attendance ? attendance.punchOutTime || null : null,
              status: attendance ? attendance.status : 'not-punched-in',
            },
        permission: user?.locationPermission?.state || 'unknown',
        permissionUpdatedAt: user?.locationPermission?.updatedAt || null,
        latest: latest
          ? {
              latitude: latest.latitude,
              longitude: latest.longitude,
              accuracy: latest.accuracy,
              timestamp: latest.timestamp,
              trackingSource: latest.trackingSource,
              isOnline: latest.trackingStatus === 'Active' && !isStale,
              isStale,
            }
          : null,
      },
    });
  } catch (err) {
    return next(err);
  }
};

// ---------------------------------------------------------------------------
// GET /api/location/stats  (Admin / SuperAdmin)
// ---------------------------------------------------------------------------
/** Real dashboard statistics — no hardcoded values. */
const getStats = async (req, res, next) => {
  try {
    const { start, end, dateKey } = getDayInfo();
    const cutoff = new Date(Date.now() - trackingService.CONFIG.freshnessThresholdMs);

    // Keep in sync with GET /api/location/employees (same employee population).
    const employeeQuery = { status: 'Active', role: { $ne: 'SuperAdmin' } };

    const totalEmployees = await User.countDocuments(employeeQuery);
    const employeeIds = await User.find(employeeQuery).select('_id').lean();
    const ids = employeeIds.map((doc) => doc._id);

    const [latestDocs, activeSessions, attendanceToday, permissionCount] = await Promise.all([
      EmployeeLocation.find({ employeeId: { $in: ids } })
        .select('employeeId timestamp trackingStatus')
        .lean(),
      TrackingSession.find({ status: 'active' }).select('employeeId source').lean(),
      Attendance.find({
        $or: [{ dateKey }, { punchInTime: { $gte: start, $lt: end } }],
      })
        .select('employeeId status')
        .lean(),
      User.countDocuments({
        ...employeeQuery,
        'locationPermission.state': { $in: ['denied', 'unsupported', 'unavailable'] },
      }),
    ]);

    const onlineIds = new Set();
    const locationIds = new Set();
    for (const doc of latestDocs) {
      locationIds.add(String(doc.employeeId));
      if (
        doc.trackingStatus === 'Active' &&
        new Date(doc.timestamp).getTime() >= cutoff.getTime()
      ) {
        onlineIds.add(String(doc.employeeId));
      }
    }

    const trackedLogin = new Set();
    const trackedAttendance = new Set();
    for (const session of activeSessions) {
      const id = String(session.employeeId);
      if (session.source === 'login') trackedLogin.add(id);
      else trackedAttendance.add(id);
    }
    const tracked = new Set([...trackedLogin, ...trackedAttendance]);

    let punchedIn = 0;
    let punchedOut = 0;
    const attendanceIds = new Set();
    for (const record of attendanceToday) {
      attendanceIds.add(String(record.employeeId));
      if (record.status === 'punched-in') punchedIn += 1;
      else punchedOut += 1;
    }

    return res.json({
      success: true,
      data: {
        totalEmployees,
        online: onlineIds.size,
        offline: Math.max(0, locationIds.size - onlineIds.size),
        tracked: tracked.size,
        trackedLogin: trackedLogin.size,
        trackedAttendance: trackedAttendance.size,
        punchedIn,
        punchedOut,
        withLocation: locationIds.size,
        noLocationData: Math.max(0, totalEmployees - locationIds.size),
        permissionUnavailable: permissionCount,
        attendanceSessionsToday: attendanceIds.size,
        freshnessThresholdMs: trackingService.CONFIG.freshnessThresholdMs,
        generatedAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    return next(err);
  }
};

const serializeSession = (session) => ({
  id: session._id,
  employeeId: session.employeeId,
  source: session.source,
  status: session.status,
  startedAt: session.startedAt,
  endedAt: session.endedAt,
  attendanceSessionId: session.attendanceSessionId,
  lastLocationAt: session.lastLocationAt,
});

module.exports = {
  startSession,
  stopSession,
  reportPermission,
  getMyTrackingStatus,
  getStats,
  getDayInfo,
};
