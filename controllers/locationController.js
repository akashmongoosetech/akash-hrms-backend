const Location = require('../models/Location');
const EmployeeLocation = require('../models/EmployeeLocation');
const TrackingSession = require('../models/TrackingSession');
const Attendance = require('../models/Attendance');
const User = require('../models/User');
const trackingService = require('../services/trackingService');

/**
 * Location ingestion + read APIs.
 *
 * Writes:
 *  - `EmployeeLocation` — one "latest fix" document per employee (cheap reads
 *    for the live map), updated only when the incoming fix is newer.
 *  - `Location`         — sampled history with a retention TTL, buffered in
 *    batches so a fix never costs more than one small write on the hot path.
 *
 * Reads join the latest fix with the employee, today's attendance and the
 * active tracking sessions so the dashboard can show login tracking and
 * attendance tracking independently.
 */

const {
  CONFIG,
  calculateDistance,
  validateLatitude,
  validateLongitude,
  validateAccuracy,
  validateTimestamp,
  emitLocationUpdate,
  emitTrackingEvent,
  forceOffline,
  recordFix,
} = trackingService;

const FRESHNESS_THRESHOLD_MS = CONFIG.freshnessThresholdMs;

// How far apart two fixes may be in *arrival* time while sharing (almost) the
// same coordinates before the second one is treated as a duplicate submit.
const DUPLICATE_WINDOW_MS = CONFIG.duplicateWindowMs;

// A fix may be this much older than the stored latest one before it is ignored
// (covers normal clock jitter; queued offline fixes are far older).
const STALE_TOLERANCE_MS = Number(process.env.LOCATION_STALE_TOLERANCE_MS) > 0
  ? Number(process.env.LOCATION_STALE_TOLERANCE_MS)
  : 2000;

/** Arrival time of the last accepted request, per employee (duplicate window). */
const lastAcceptedAt = new Map();

const isFresh = (timestamp) =>
  Date.now() - new Date(timestamp).getTime() < FRESHNESS_THRESHOLD_MS;

const attendanceSummary = (record) =>
  record
    ? {
        status: record.status,
        punchInTime: record.punchInTime,
        punchOutTime: record.punchOutTime || null,
        id: record._id,
      }
    : null;

// ---------------------------------------------------------------------------
// POST /api/location/update
// ---------------------------------------------------------------------------
const updateLocation = async (req, res) => {
  try {
    const employeeId = req.user._id;
    const {
      latitude,
      longitude,
      accuracy,
      timestamp,
      altitude,
      heading,
      speed,
      deviceInfo,
      address,
      trackingSource,
    } = req.body;

    // Validate coordinates + timestamp
    const lat = validateLatitude(latitude);
    const lon = validateLongitude(longitude);
    const acc = validateAccuracy(accuracy);
    const ts = validateTimestamp(timestamp);
    const source = trackingSource === 'attendance' ? 'attendance' : 'login';

    const employeeKey = String(employeeId);
    const now = Date.now();
    const previous = await EmployeeLocation.findOne({ employeeId })
      .select('latitude longitude timestamp trackingStatus')
      .lean();

    if (previous) {
      // Duplicate submit: same spot, arrived within the duplicate window.
      const distance = calculateDistance(previous.latitude, previous.longitude, lat, lon);
      const lastArrival = lastAcceptedAt.get(employeeKey) || 0;
      if (distance < 1 && now - lastArrival < DUPLICATE_WINDOW_MS) {
        return res.status(200).json({
          success: true,
          suppressed: true,
          message: 'Duplicate location update suppressed',
          data: null,
        });
      }

      // Ordering guard: an out-of-order (e.g. queued offline) fix must never
      // overwrite a newer one. The response is a success so the client can
      // safely drop the queued item.
      const storedTime = new Date(previous.timestamp).getTime();
      if (ts.getTime() < storedTime - STALE_TOLERANCE_MS) {
        return res.status(200).json({
          success: true,
          ignored: true,
          reason: 'stale',
          latestTimestamp: previous.timestamp,
          data: null,
        });
      }
    }

    // Attendance fixes require a real, currently open attendance session that
    // the *server* resolves — the client's copy is never trusted.
    let attendance = null;
    if (source === 'attendance') {
      attendance = await Attendance.findOne({ employeeId, status: 'punched-in' })
        .sort({ punchInTime: -1 })
        .select('_id punchInTime punchOutTime status');
      if (!attendance) {
        return res.status(409).json({
          success: false,
          code: 'no_active_attendance',
          message: 'No active attendance session. Punch in to send attendance locations.',
        });
      }
    }

    // Login fixes are allowed for any authenticated employee; the session is
    // created on demand so a restarted server (or a client that skipped the
    // session call) keeps working.
    const session = await TrackingSession.ensureActive(
      employeeId,
      source,
      attendance ? { attendanceSessionId: attendance._id } : {}
    );

    const payloadData = {
      latitude: lat,
      longitude: lon,
      accuracy: acc,
      altitude: altitude !== undefined && altitude !== null ? Number(altitude) : null,
      heading: heading !== undefined && heading !== null ? Number(heading) : null,
      speed: speed !== undefined && speed !== null ? Number(speed) : null,
      address: typeof address === 'string' ? address.slice(0, 500) : '',
      deviceInfo: deviceInfo && typeof deviceInfo === 'object' ? deviceInfo : {},
      timestamp: ts,
      trackingSource: source,
      attendanceSessionId: attendance ? attendance._id : null,
      sessionId: session._id,
      trackingStatus: 'Active',
    };

    // Persist: latest fix (timestamp-ordered), sampled history and geofence
    // evaluation all happen in one shared code path.
    const { stored, historyQueued, alerts, becameOnline } = await recordFix(
      employeeId,
      payloadData
    );

    lastAcceptedAt.set(employeeKey, now);
    if (lastAcceptedAt.size > 20000) {
      // Bound memory: drop entries that can no longer be inside the window.
      const cutoff = now - DUPLICATE_WINDOW_MS;
      for (const [key, value] of lastAcceptedAt) {
        if (value < cutoff) lastAcceptedAt.delete(key);
      }
    }

    // Touch the session so "currently tracked" stays accurate.
    TrackingSession.updateOne(
      { _id: session._id },
      { $set: { lastLocationAt: new Date() } }
    ).catch((err) => console.error('Session touch failed:', err.message));

    // Offline → online transition (emitted once per transition).
    if (becameOnline) {
      emitTrackingEvent(req, 'tracking:employee:online', {
        employeeId: employeeKey,
        timestamp: ts.toISOString(),
        trackingSource: source,
      });
    }

    // Fan out to the admin room (throttled per employee).
    const [employee, activeSessions] = await Promise.all([
      User.findById(employeeId)
        .select('firstName lastName email photo employeeCode role department')
        .populate('department', 'name')
        .lean(),
      TrackingSession.find({ employeeId, status: 'active' }).select('source').lean(),
    ]);

    const finalLocation = stored || payloadData;
    const finalTimestamp = new Date(finalLocation.timestamp || ts);

    emitLocationUpdate(req, {
      employeeId: employeeKey,
      employee: employee
        ? {
            firstName: employee.firstName,
            lastName: employee.lastName,
            email: employee.email,
            photo: employee.photo || null,
            employeeCode: employee.employeeCode || null,
            role: employee.role,
            department:
              employee.department && employee.department.name
                ? employee.department.name
                : null,
          }
        : null,
      location: {
        latitude: finalLocation.latitude,
        longitude: finalLocation.longitude,
        accuracy: finalLocation.accuracy,
        altitude: finalLocation.altitude ?? null,
        heading: finalLocation.heading ?? null,
        speed: finalLocation.speed ?? null,
        timestamp: finalTimestamp.toISOString(),
        trackingStatus: finalLocation.trackingStatus || 'Active',
        trackingSource: finalLocation.trackingSource || source,
      },
      attendance: attendanceSummary(attendance),
      tracking: {
        login: activeSessions.some((s) => s.source === 'login'),
        attendance: activeSessions.some((s) => s.source === 'attendance'),
      },
      alerts,
    });

    return res.status(201).json({
      success: true,
      data: stored,
      historyRecorded: historyQueued,
      alerts,
    });
  } catch (error) {
    console.error('Error updating location:', error);
    return res.status(400).json({ message: error.message || 'Server error updating location' });
  }
};

// ---------------------------------------------------------------------------
// POST /api/location/stop
// ---------------------------------------------------------------------------
const stopTracking = async (req, res) => {
  try {
    const employeeId = req.user._id;

    // Close every open session and flip the stored status. The historical
    // implementation tried to insert a placeholder document with a null
    // latitude, which the schema rejects — that path always failed.
    await TrackingSession.updateMany(
      { employeeId, status: 'active' },
      { $set: { status: 'stopped', endedAt: new Date(), stopReason: 'manual' } }
    );
    await Location.stopTracking(employeeId);
    await EmployeeLocation.updateOne(
      { employeeId },
      { $set: { trackingStatus: 'Inactive' } }
    );
    await User.findByIdAndUpdate(employeeId, { trackingEnabled: false });

    const wentOffline = forceOffline(req, employeeId, 'manual');

    return res.json({
      success: true,
      message: 'Tracking stopped successfully',
      trackingStatus: 'Inactive',
      offlineEventSent: wentOffline,
    });
  } catch (error) {
    console.error('Error stopping tracking:', error);
    return res.status(500).json({ message: 'Server error stopping tracking' });
  }
};

// ---------------------------------------------------------------------------
// Shared read helper: latest fixes + employee + attendance + sessions
// ---------------------------------------------------------------------------
const buildLiveList = async ({ employeeIds = null } = {}) => {
  const latestQuery = employeeIds ? { employeeId: { $in: employeeIds } } : {};
  const latestDocs = await EmployeeLocation.find(latestQuery).lean();
  if (latestDocs.length === 0) return [];

  const ids = latestDocs.map((doc) => doc.employeeId);
  const { start, end, dateKey } = getDayInfo();

  const [users, attendanceToday, sessions] = await Promise.all([
    User.find({ _id: { $in: ids } })
      .select('firstName lastName email photo employeeCode role department status locationPermission')
      .populate('department', 'name')
      .lean(),
    Attendance.find({
      employeeId: { $in: ids },
      $or: [{ dateKey }, { punchInTime: { $gte: start, $lt: end } }],
    })
      .select('employeeId status punchInTime punchOutTime')
      .lean(),
    TrackingSession.find({ employeeId: { $in: ids }, status: 'active' })
      .select('employeeId source startedAt lastLocationAt')
      .lean(),
  ]);

  const userById = new Map(users.map((u) => [String(u._id), u]));
  const attendanceByEmployee = new Map(
    attendanceToday.map((a) => [String(a.employeeId), a])
  );
  const sessionsByEmployee = new Map();
  for (const session of sessions) {
    const key = String(session.employeeId);
    if (!sessionsByEmployee.has(key)) sessionsByEmployee.set(key, []);
    sessionsByEmployee.get(key).push(session);
  }

  return latestDocs.map((doc) => {
    const user = userById.get(String(doc.employeeId));
    const attendance = attendanceByEmployee.get(String(doc.employeeId)) || null;
    const employeeSessions = sessionsByEmployee.get(String(doc.employeeId)) || [];
    const stale = !isFresh(doc.timestamp);

    return {
      _id: doc._id,
      employeeId: doc.employeeId,
      employeeName: user ? `${user.firstName} ${user.lastName}` : 'Unknown Employee',
      employeeEmail: user ? user.email : '',
      employeePhoto: user ? user.photo || null : null,
      employeeCode: user ? user.employeeCode || null : null,
      department:
        user && user.department && user.department.name ? user.department.name : '',
      role: user ? user.role : null,
      permission: user && user.locationPermission ? user.locationPermission.state : 'unknown',
      latitude: doc.latitude,
      longitude: doc.longitude,
      accuracy: doc.accuracy,
      altitude: doc.altitude,
      heading: doc.heading,
      speed: doc.speed,
      timestamp: doc.timestamp,
      trackingStatus: doc.trackingStatus,
      trackingSource: doc.trackingSource,
      attendance: attendanceSummary(attendance),
      tracking: {
        login: employeeSessions.some((s) => s.source === 'login'),
        attendance: employeeSessions.some((s) => s.source === 'attendance'),
      },
      isLatest: true,
      isStale: stale,
      isOnline: doc.trackingStatus === 'Active' && !stale,
    };
  });
};

/** Local day boundaries (same convention as the attendance module). */
function getDayInfo(input = new Date()) {
  const start = new Date(input);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  const pad = (n) => String(n).padStart(2, '0');
  const dateKey = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`;
  return { start, end, dateKey };
}

// ---------------------------------------------------------------------------
// GET /api/location/live
// ---------------------------------------------------------------------------
const getLiveLocations = async (req, res) => {
  try {
    const locations = await buildLiveList();

    return res.json({
      success: true,
      count: locations.length,
      data: locations,
      freshnessThresholdMs: FRESHNESS_THRESHOLD_MS,
    });
  } catch (error) {
    console.error('Error getting live locations:', error);
    return res.status(500).json({ message: 'Server error getting live locations' });
  }
};

// ---------------------------------------------------------------------------
// GET /api/location/history/:employeeId
// ---------------------------------------------------------------------------
const getLocationHistory = async (req, res) => {
  try {
    const { employeeId } = req.params;
    const { startDate, endDate, page = 1, limit = 100 } = req.query;

    const query = { employeeId };

    if (startDate || endDate) {
      query.timestamp = {};
      if (startDate) query.timestamp.$gte = new Date(startDate);
      if (endDate) query.timestamp.$lte = new Date(endDate);
    }

    const skip = (parseInt(page, 10) - 1) * parseInt(limit, 10);

    const [total, locations] = await Promise.all([
      Location.countDocuments(query),
      Location.find(query)
        .select('latitude longitude timestamp accuracy altitude heading speed trackingStatus trackingSource')
        .sort({ timestamp: 1 })
        .skip(skip)
        .limit(parseInt(limit, 10))
        .lean(),
    ]);

    return res.json({
      success: true,
      count: locations.length,
      total,
      data: locations,
      pagination: {
        currentPage: parseInt(page, 10),
        totalPages: Math.ceil(total / parseInt(limit, 10)),
        totalItems: total,
        itemsPerPage: parseInt(limit, 10),
      },
    });
  } catch (error) {
    console.error('Error getting location history:', error);
    return res.status(500).json({ message: 'Server error getting location history' });
  }
};

// ---------------------------------------------------------------------------
// GET /api/location/current/:employeeId
// ---------------------------------------------------------------------------
const getCurrentLocation = async (req, res) => {
  try {
    const { employeeId } = req.params;

    const [location, employee, sessions, attendance] = await Promise.all([
      EmployeeLocation.findOne({ employeeId }).lean(),
      User.findById(employeeId)
        .select('firstName lastName email photo employeeCode role department')
        .populate('department', 'name')
        .lean(),
      TrackingSession.find({ employeeId, status: 'active' }).select('source').lean(),
      Attendance.findOne({ employeeId, status: 'punched-in' })
        .sort({ punchInTime: -1 })
        .select('punchInTime punchOutTime status')
        .lean(),
    ]);

    if (!location) {
      return res.status(404).json({ message: 'No location found for this employee' });
    }

    const stale = !isFresh(location.timestamp);
    return res.json({
      success: true,
      data: {
        ...location,
        employee,
        attendance: attendanceSummary(attendance),
        tracking: {
          login: sessions.some((s) => s.source === 'login'),
          attendance: sessions.some((s) => s.source === 'attendance'),
        },
        isOnline: location.trackingStatus === 'Active' && !stale,
        isStale: stale,
      },
    });
  } catch (error) {
    console.error('Error getting current location:', error);
    return res.status(500).json({ message: 'Server error getting current location' });
  }
};

// ---------------------------------------------------------------------------
// GET /api/location/my-location
// ---------------------------------------------------------------------------
const getMyLocation = async (req, res) => {
  try {
    const employeeId = req.user._id;

    const [location, sessions] = await Promise.all([
      EmployeeLocation.findOne({ employeeId }).lean(),
      TrackingSession.find({ employeeId, status: 'active' }).select('source').lean(),
    ]);

    if (!location) {
      return res.status(404).json({ message: 'No location found' });
    }

    const stale = !isFresh(location.timestamp);
    return res.json({
      success: true,
      data: {
        ...location,
        tracking: {
          login: sessions.some((s) => s.source === 'login'),
          attendance: sessions.some((s) => s.source === 'attendance'),
        },
        isOnline: location.trackingStatus === 'Active' && !stale,
        isStale: stale,
      },
    });
  } catch (error) {
    console.error('Error getting my location:', error);
    return res.status(500).json({ message: 'Server error getting location' });
  }
};

// ---------------------------------------------------------------------------
// GET /api/location/employees
// ---------------------------------------------------------------------------
const getEmployeesForTracking = async (req, res) => {
  try {
    const { search, page = 1, limit = 100 } = req.query;

    // Same population as GET /api/location/stats.
    const query = { status: 'Active', role: { $ne: 'SuperAdmin' } };

    if (search) {
      query.$or = [
        { firstName: { $regex: search, $options: 'i' } },
        { lastName: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
        { employeeCode: { $regex: search, $options: 'i' } },
      ];
    }

    const pageNum = parseInt(page, 10) || 1;
    const limitNum = parseInt(limit, 10) || 100;
    const skip = (pageNum - 1) * limitNum;

    const totalEmployees = await User.countDocuments(query);
    const employees = await User.find(query)
      .select(
        'firstName lastName email photo employeeCode department role status trackingEnabled locationPermission'
      )
      .populate('department', 'name')
      .sort({ firstName: 1, lastName: 1 })
      .skip(skip)
      .limit(limitNum)
      .lean();

    if (employees.length === 0) {
      return res.json({
        success: true,
        count: 0,
        data: [],
        pagination: {
          currentPage: pageNum,
          totalPages: Math.ceil(totalEmployees / limitNum),
          totalItems: totalEmployees,
          itemsPerPage: limitNum,
        },
      });
    }

    const ids = employees.map((emp) => emp._id);
    const { start, end, dateKey } = getDayInfo();

    const [latestDocs, sessions, attendanceToday] = await Promise.all([
      EmployeeLocation.find({ employeeId: { $in: ids } })
        .select('latitude longitude accuracy timestamp trackingStatus trackingSource')
        .lean(),
      TrackingSession.find({ employeeId: { $in: ids }, status: 'active' })
        .select('employeeId source lastLocationAt')
        .lean(),
      Attendance.find({
        employeeId: { $in: ids },
        $or: [{ dateKey }, { punchInTime: { $gte: start, $lt: end } }],
      })
        .select('employeeId status punchInTime punchOutTime')
        .lean(),
    ]);

    const locationMap = new Map();
    for (const doc of latestDocs) {
      const stale = !isFresh(doc.timestamp);
      locationMap.set(String(doc.employeeId), {
        latitude: doc.latitude,
        longitude: doc.longitude,
        accuracy: doc.accuracy,
        timestamp: doc.timestamp,
        trackingStatus: doc.trackingStatus,
        trackingSource: doc.trackingSource,
        isOnline: doc.trackingStatus === 'Active' && !stale,
        isStale: stale,
      });
    }

    const sessionMap = new Map();
    for (const session of sessions) {
      const key = String(session.employeeId);
      if (!sessionMap.has(key)) sessionMap.set(key, { login: false, attendance: false });
      sessionMap.get(key)[session.source] = true;
    }

    const attendanceMap = new Map();
    for (const record of attendanceToday) {
      attendanceMap.set(String(record.employeeId), record);
    }

    const enhancedEmployees = employees.map((emp) => {
      const loc = locationMap.get(String(emp._id)) || {};
      const tracking = sessionMap.get(String(emp._id)) || { login: false, attendance: false };
      const attendance = attendanceMap.get(String(emp._id)) || null;
      const departmentName =
        emp.department && typeof emp.department === 'object' ? emp.department.name : '';

      return {
        _id: emp._id,
        employeeId: emp._id,
        employeeName: `${emp.firstName} ${emp.lastName}`,
        employeeEmail: emp.email,
        employeePhoto: emp.photo,
        employeeCode: emp.employeeCode || null,
        department: departmentName,
        role: emp.role,
        status: emp.status,
        trackingEnabled: emp.trackingEnabled,
        permission: emp.locationPermission ? emp.locationPermission.state : 'unknown',
        tracking,
        attendance: attendanceSummary(attendance),
        latitude: loc.latitude,
        longitude: loc.longitude,
        isOnline: loc.isOnline || false,
        isStale: loc.isStale || false,
        trackingStatus: loc.trackingStatus || null,
        trackingSource: loc.trackingSource || null,
        accuracy: loc.accuracy,
        timestamp: loc.timestamp,
      };
    });

    return res.json({
      success: true,
      count: enhancedEmployees.length,
      data: enhancedEmployees,
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(totalEmployees / limitNum),
        totalItems: totalEmployees,
        itemsPerPage: limitNum,
      },
    });
  } catch (error) {
    console.error('Error getting employees for tracking:', error);
    return res.status(500).json({ message: 'Server error getting employees for tracking' });
  }
};

// ---------------------------------------------------------------------------
// GET /api/location/status/:employeeId  (admin)
// ---------------------------------------------------------------------------
const getLocationStatus = async (req, res) => {
  try {
    const { employeeId } = req.params;

    if (!employeeId || employeeId === 'undefined' || employeeId === 'null') {
      return res.status(400).json({ message: 'employeeId is required' });
    }

    const [location, sessions] = await Promise.all([
      EmployeeLocation.findOne({ employeeId })
        .select('timestamp trackingStatus trackingSource')
        .lean(),
      TrackingSession.find({ employeeId, status: 'active' }).select('source').lean(),
    ]);

    if (!location) {
      return res.json({
        success: true,
        data: {
          isOnline: false,
          isStale: false,
          trackingStatus: 'Offline',
          lastSeen: null,
          tracking: { login: false, attendance: false },
        },
      });
    }

    const stale = !isFresh(location.timestamp);
    return res.json({
      success: true,
      data: {
        isOnline: location.trackingStatus === 'Active' && !stale,
        isStale: stale,
        trackingStatus: location.trackingStatus,
        trackingSource: location.trackingSource,
        lastSeen: location.timestamp,
        tracking: {
          login: sessions.some((s) => s.source === 'login'),
          attendance: sessions.some((s) => s.source === 'attendance'),
        },
      },
    });
  } catch (error) {
    console.error('Error getting location status:', error);
    return res.status(500).json({ message: 'Server error getting location status' });
  }
};

// ---------------------------------------------------------------------------
// POST /api/location/consent/give
// Give location tracking consent
// ---------------------------------------------------------------------------
const giveLocationConsent = async (req, res) => {
  try {
    const employeeId = req.user._id;
    const { version } = req.body;

    const user = await User.findById(employeeId);
    if (!user) return res.status(404).json({ message: 'User not found' });

    user.locationConsent = {
      given: true,
      givenAt: new Date(),
      version: version || '1.0',
      ipAddress: req.ip,
      userAgent: req.get('User-Agent'),
    };

    await user.save();

    res.json({ 
      success: true, 
      message: 'Location consent given successfully',
      consent: user.locationConsent 
    });
  } catch (err) {
    console.error('giveLocationConsent error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// ---------------------------------------------------------------------------
// POST /api/location/consent/revoke
// Revoke location tracking consent
// ---------------------------------------------------------------------------
const revokeLocationConsent = async (req, res) => {
  try {
    const employeeId = req.user._id;

    const user = await User.findById(employeeId);
    if (!user) return res.status(404).json({ message: 'User not found' });

    // Stop any active tracking sessions
    const TrackingSession = require('../models/TrackingSession');
    await TrackingSession.updateMany(
      { employeeId, status: 'active' },
      { $set: { status: 'stopped', endedAt: new Date(), stopReason: 'consent_revoked' } }
    );

    // Update user consent
    user.locationConsent = {
      given: false,
      givenAt: null,
      version: user.locationConsent?.version || '1.0',
      ipAddress: req.ip,
      userAgent: req.get('User-Agent'),
    };

    await user.save();

    // Force offline in tracking service
    const { forceOffline } = require('../services/trackingService');
    const io = req.app.get('io');
    if (io) {
      forceOffline(io, employeeId, 'consent_revoked');
    }

    res.json({ 
      success: true, 
      message: 'Location consent revoked successfully. All tracking stopped.',
      consent: user.locationConsent 
    });
  } catch (err) {
    console.error('revokeLocationConsent error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// ---------------------------------------------------------------------------
// GET /api/location/consent
// Get current consent status
// ---------------------------------------------------------------------------
const getLocationConsent = async (req, res) => {
  try {
    const employeeId = req.user._id;

    const user = await User.findById(employeeId).select('locationConsent');
    if (!user) return res.status(404).json({ message: 'User not found' });

    res.json({ 
      success: true, 
      consent: user.locationConsent || { given: false } 
    });
  } catch (err) {
    console.error('getLocationConsent error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

module.exports = {
  updateLocation,
  stopTracking,
  getLiveLocations,
  getLocationHistory,
  getCurrentLocation,
  getMyLocation,
  getLocationStatus,
  getEmployeesForTracking,
  buildLiveList,
  calculateDistance,
  FRESHNESS_THRESHOLD_MS,
  giveLocationConsent,
  revokeLocationConsent,
  getLocationConsent,
};
