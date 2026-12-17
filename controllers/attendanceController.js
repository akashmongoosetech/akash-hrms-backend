const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const axios = require('axios');
const Attendance = require('../models/Attendance');
const PunchTime = require('../models/PunchTime');
const User = require('../models/User');
const TrackingSession = require('../models/TrackingSession');
const attendanceUpload = require('../middleware/attendanceUpload');
const trackingService = require('../services/trackingService');
const { withTransaction } = require('../utils/transactions');
const {
  getAttendanceStatuses,
  parseDateKey,
  addDaysToKey,
  dateKeyInTz,
} = require('../services/attendanceStatusService');

// Check if MongoDB supports transactions (replica set)
const supportsTransactions = () => {
  try {
    return mongoose.connection.readyState === 1 && 
      mongoose.connection.client && 
      mongoose.connection.client.topology && 
      mongoose.connection.client.topology.s && 
      mongoose.connection.client.topology.s.options && 
      mongoose.connection.client.topology.s.options.replicaSet;
  } catch {
    return false;
  }
};

const ACCURACY_THRESHOLD = Number(
  process.env.PUNCH_IN_ACCURACY_THRESHOLD || process.env.ATTENDANCE_ACCURACY_THRESHOLD || 250
);
const MAX_TEXT_LENGTH = 500;
const PRIVILEGED_ROLES = ['HR', 'Manager', 'Admin', 'SuperAdmin'];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const pad = (n) => String(n).padStart(2, '0');

/** Start-of-day / end-of-day / YYYY-MM-DD for the server's local timezone. */
const getDayInfo = (input = new Date()) => {
  const start = new Date(input);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  const dateKey = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`;
  return { start, end, dateKey };
};

const cleanText = (value, max = MAX_TEXT_LENGTH) => {
  if (value === undefined || value === null) return '';
  return String(value).trim().slice(0, max);
};

const formatHours = (minutes) => {
  if (minutes === null || minutes === undefined) return null;
  const total = Math.max(0, Math.round(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${pad(h)}:${pad(m)}`;
};

const isPrivileged = (user) => !!user && PRIVILEGED_ROLES.includes(user.role);

const parseCoordinate = (value, field, min, max) => {
  const num = Number(value);
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new HttpError(400, `Invalid ${field}. Expected a number between ${min} and ${max}.`);
  }
  return num;
};

const parseLocation = (body = {}, extra = {}) => {
  const latitude = parseCoordinate(body.latitude, 'latitude', -90, 90);
  const longitude = parseCoordinate(body.longitude, 'longitude', -180, 180);

  const accuracy = Number(body.accuracy);
  if (!Number.isFinite(accuracy) || accuracy < 0) {
    throw new HttpError(400, 'Invalid GPS accuracy value.');
  }
  if (accuracy > ACCURACY_THRESHOLD) {
    throw new HttpError(
      400,
      `GPS accuracy too low (${accuracy.toFixed(1)}m). Required within ${ACCURACY_THRESHOLD}m. Please move to an open area and retry.`
    );
  }

  let capturedAt = new Date();
  if (body.timestamp) {
    const parsed = new Date(body.timestamp);
    if (!Number.isNaN(parsed.getTime())) capturedAt = parsed;
  }

  return {
    latitude,
    longitude,
    accuracy,
    address: cleanText(extra.address ?? body.address),
    city: cleanText(extra.city ?? body.city, 120),
    state: cleanText(extra.state ?? body.state, 120),
    area: cleanText(extra.area ?? body.area, 160),
    postalCode: cleanText(extra.postalCode ?? body.postalCode, 24),
    capturedAt,
  };
};

const parseDeviceInfo = (raw) => {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};

/** Sniff the first bytes of a local upload so a renamed .exe cannot pass as a JPEG. */
const isRealImage = (filePath) => {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(12);
    const read = fs.readSync(fd, buffer, 0, 12, 0);
    fs.closeSync(fd);
    if (read < 4) return false;

    const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const isPng =
      read >= 8 &&
      buffer.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const isWebp =
      read >= 12 &&
      buffer.slice(0, 4).toString('ascii') === 'RIFF' &&
      buffer.slice(8, 12).toString('ascii') === 'WEBP';

    return isJpeg || isPng || isWebp;
  } catch {
    return false;
  }
};

const storedRef = (file) => {
  if (!file) return null;
  if (typeof file.path === 'string' && /^https?:\/\//i.test(file.path)) return file.path;
  return file.filename || path.basename(file.path || '');
};

const removeLocalFile = (file) => {
  if (!file || !file.path || /^https?:\/\//i.test(file.path)) return;
  try {
    fs.unlinkSync(file.path);
  } catch {
    /* already gone */
  }
};

const validateUploadedSelfie = (file) => {
  if (!file) {
    throw new HttpError(400, 'A live selfie captured from the camera is required.');
  }
  if (file.path && !/^https?:\/\//i.test(file.path) && !isRealImage(file.path)) {
    removeLocalFile(file);
    throw new HttpError(400, 'The uploaded selfie is not a valid image.');
  }
  if (file.size && file.size > attendanceUpload.MAX_SELFIE_SIZE) {
    removeLocalFile(file);
    throw new HttpError(413, 'Selfie image is too large (maximum 5 MB).');
  }
  return storedRef(file);
};

const serialize = (record) => {
  if (!record) return null;

  const plain = typeof record.toObject === 'function' ? record.toObject() : record;
  const employee = plain.employeeId;

  const totalMinutes =
    plain.totalWorkingMinutes !== undefined && plain.totalWorkingMinutes !== null
      ? plain.totalWorkingMinutes
      : plain.punchOutTime && plain.punchInTime
        ? Math.max(0, Math.round((new Date(plain.punchOutTime) - new Date(plain.punchInTime)) / 60000))
        : null;

  const employeeSummary =
    employee && employee.firstName
      ? {
          _id: employee._id,
          id: employee._id,
          firstName: employee.firstName,
          lastName: employee.lastName,
          email: employee.email,
          photo: employee.photo || null,
        }
      : undefined;

  return {
    id: plain._id,
    employeeId: employee && employee._id ? employee._id : employee,
    employee: employeeSummary,
    date: plain.date || plain.punchInTime,
    dateKey: plain.dateKey || null,
    status: plain.status || (plain.punchOutTime ? 'punched-out' : 'punched-in'),
    punchInTime: plain.punchInTime,
    punchOutTime: plain.punchOutTime || null,
    totalWorkingMinutes: totalMinutes,
    totalWorkingHours: formatHours(totalMinutes),
    punchIn: {
      time: plain.punchInTime,
      location: plain.punchInLocation || null,
      hasSelfie: !!plain.punchInSelfie,
    },
    punchOut: plain.punchOutTime
      ? {
          time: plain.punchOutTime,
          location: plain.punchOutLocation || null,
          hasSelfie: !!plain.punchOutSelfie,
        }
      : null,
    verificationStatus: plain.verificationStatus,
    autoPunchOut: !!plain.autoPunchOut,
    deviceInfo: plain.deviceInfo || {},
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
};

const emit = (req, event, payload) => {
  try {
    const io = req.app && req.app.get('io');
    if (io) io.emit(event, payload);
  } catch {
    /* sockets are best-effort */
  }
};

/** Keep the legacy PunchTime collection in sync so older screens/reports work. */
const syncLegacyPunchIn = async (employeeId, punchInTime, session = null) => {
  try {
    const start = new Date(punchInTime);
    start.setHours(0, 0, 0, 0);
    const query = {
      employee: employeeId,
      punchOutTime: null,
      punchInTime: { $gte: start },
    };
    const active = session 
      ? await PunchTime.findOne(query).session(session)
      : await PunchTime.findOne(query);
    if (active) return;
    if (session) {
      await PunchTime.create([{ employee: employeeId, punchInTime }], { session });
    } else {
      await PunchTime.create({ employee: employeeId, punchInTime });
    }
  } catch (err) {
    console.error('Legacy punch-in sync failed:', err.message);
  }
};

const syncLegacyPunchOut = async (employeeId, punchOutTime, session = null) => {
  try {
    const start = new Date(punchOutTime);
    start.setHours(0, 0, 0, 0);
    const query = {
      employee: employeeId,
      punchOutTime: null,
      punchInTime: { $gte: start },
    };
    const active = session
      ? await PunchTime.findOne(query).sort({ punchInTime: -1 }).session(session)
      : await PunchTime.findOne(query).sort({ punchInTime: -1 });
    if (!active) return;
    active.punchOutTime = punchOutTime;
    active.totalDuration = Math.max(0, new Date(punchOutTime) - new Date(active.punchInTime));
    if (session) {
      await active.save({ session });
    } else {
      await active.save();
    }
  } catch (err) {
    console.error('Legacy punch-out sync failed:', err.message);
  }
};

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------------------------------------------------------------------------
// POST /api/attendance/punch-in
// ---------------------------------------------------------------------------
const punchIn = async (req, res, next) => {
  try {
    const employeeId = req.user._id;
    const now = new Date();
    const { start, end, dateKey } = getDayInfo(now);

    // Match both the new dateKey and any legacy record created today that
    // predates dateKey so a single session per workday is always enforced.
    const existing = await Attendance.findOne({
      employeeId,
      $or: [{ dateKey }, { punchInTime: { $gte: start, $lt: end } }],
    }).sort({ punchInTime: -1 });
    if (existing) {
      removeLocalFile(req.file);
      if (existing.status === 'punched-in') {
        throw new HttpError(409, 'You already have an active punch-in for today.');
      }
      throw new HttpError(409, 'Your attendance for today is already completed.');
    }

    const location = parseLocation(req.body);
    const selfieRef = validateUploadedSelfie(req.file);

    // Use transaction for atomic operations (falls back if not supported)
    const useTransactions = supportsTransactions();
    const result = await withTransaction(async (session) => {
      const createOptions = session ? { session } : {};
      const attendance = await Attendance.create([{
        employeeId,
        date: start,
        dateKey,
        punchInTime: now,
        punchInSelfie: selfieRef,
        punchInLocation: location,
        status: 'punched-in',
        verificationStatus: 'pending',
        deviceInfo: parseDeviceInfo(req.body.deviceInfo),
      }], createOptions);

      // Sync legacy PunchTime collection within transaction (or without if not supported)
      await syncLegacyPunchIn(employeeId, now, session);

      return attendance[0];
    });

    const attendance = result;

    const populated = await Attendance.findById(attendance._id).populate(
      'employeeId',
      'firstName lastName email photo'
    );

    const serialized = serialize(populated);

    emit(req, 'punch-in', {
      attendance: serialized,
      employee: serialized.employee,
      punchTime: {
        _id: serialized.id,
        employee: serialized.employee,
        punchInTime: serialized.punchInTime,
        punchOutTime: serialized.punchOutTime,
      },
    });

    // Start attendance-based tracking on punch-in (tracking condition 2).
    // The punch coordinates enter the same shared fix pipeline as live
    // updates, so the map, history and geofences all see them identically.
    try {
      await User.findByIdAndUpdate(employeeId, { trackingEnabled: true });

      const session = await TrackingSession.ensureActive(employeeId, 'attendance', {
        attendanceSessionId: attendance._id,
      });

      const punchLocation = serialized.punchIn.location;
      let becameOnline = false;
      let alerts = [];

      if (punchLocation && punchLocation.latitude != null && punchLocation.longitude != null) {
        const recorded = await trackingService.recordFix(employeeId, {
          latitude: punchLocation.latitude,
          longitude: punchLocation.longitude,
          accuracy: punchLocation.accuracy || 0,
          altitude: null,
          heading: null,
          speed: null,
          address: punchLocation.address || '',
          deviceInfo: attendance.deviceInfo || {},
          timestamp: punchLocation.capturedAt || serialized.punchInTime,
          trackingSource: 'attendance',
          attendanceSessionId: attendance._id,
          sessionId: session._id,
          trackingStatus: 'Active',
        });
        becameOnline = recorded.becameOnline;
        alerts = recorded.alerts;
      }

      const io = req.app.get('io');
      if (io) {
        io.to('tracking-admins').emit('tracking:start', {
          employeeId,
          employee: serialized.employee,
          timestamp: serialized.punchInTime,
          trackingStatus: 'Active',
          source: 'attendance',
          attendanceId: attendance._id,
        });

        if (becameOnline) {
          io.to('tracking-admins').emit('tracking:employee:online', {
            employeeId: String(employeeId),
            timestamp: new Date(serialized.punchInTime).toISOString(),
            trackingSource: 'attendance',
          });
        }
      }

      if (alerts && alerts.length > 0) {
        console.log(`Geofence alerts on punch-in for ${employeeId}: ${alerts.length}`);
      }
    } catch (trackErr) {
      console.error('Tracking start integration error:', trackErr.message);
    }

    return res.status(201).json({
      success: true,
      message: 'Punched in successfully.',
      attendance: serialized,
    });
  } catch (err) {
    removeLocalFile(req.file);
    return next(err);
  }
};

// ---------------------------------------------------------------------------
// POST /api/attendance/punch-out
// ---------------------------------------------------------------------------
const punchOut = async (req, res, next) => {
  try {
    const employeeId = req.user._id;
    const now = new Date();
    const { start, end, dateKey } = getDayInfo(now);

    const record = await Attendance.findOne({
      employeeId,
      $or: [{ dateKey }, { punchInTime: { $gte: start, $lt: end } }],
    }).sort({ punchInTime: -1 });

    if (!record) {
      removeLocalFile(req.file);
      throw new HttpError(400, 'You have not punched in yet today.');
    }
    if (record.status === 'punched-out') {
      removeLocalFile(req.file);
      throw new HttpError(409, 'You have already punched out for today.');
    }

    const location = parseLocation(req.body);
    const selfieRef = validateUploadedSelfie(req.file);

    const totalWorkingMinutes = Math.max(
      0,
      Math.round((now.getTime() - new Date(record.punchInTime).getTime()) / 60000)
    );

    // Use transaction for atomic operations (falls back if not supported)
    const result = await withTransaction(async (session) => {
      const updateOptions = session ? { new: true, runValidators: true, session } : { new: true, runValidators: true };
      // Conditional update makes duplicate/concurrent punch-outs safe: only the
      // first request can transition the session from punched-in to punched-out.
      const updated = await Attendance.findOneAndUpdate(
        { _id: record._id, status: 'punched-in' },
        {
          $set: {
            punchOutTime: now,
            punchOutSelfie: selfieRef,
            punchOutLocation: location,
            totalWorkingMinutes,
            status: 'punched-out',
            autoPunchOut: false,
          },
        },
        updateOptions
      );

      if (!updated) {
        throw new HttpError(409, 'You have already punched out for today.');
      }

      // Sync legacy PunchTime collection within transaction (or without if not supported)
      await syncLegacyPunchOut(employeeId, now, session);

      return updated;
    });

    const updated = result;

    const populated = await Attendance.findById(updated._id).populate(
      'employeeId',
      'firstName lastName email photo'
    );

    const serialized = serialize(populated);

    emit(req, 'punch-out', {
      attendance: serialized,
      employee: serialized.employee,
      punchTime: {
        _id: serialized.id,
        employee: serialized.employee,
        punchInTime: serialized.punchInTime,
        punchOutTime: serialized.punchOutTime,
        totalDuration: serialized.totalWorkingMinutes
          ? serialized.totalWorkingMinutes * 60000
          : null,
      },
    });

    // Stop attendance-based tracking on punch-out. Login-based tracking is
    // independent and keeps running when the employee is still logged in
    // (Scenario 3), so the stored status only drops to Inactive when no
    // session of any kind remains.
    try {
      await TrackingSession.stopActive(employeeId, 'attendance', 'punch-out');

      const loginSession = await TrackingSession.findOne({
        employeeId,
        source: 'login',
        status: 'active',
      })
        .select('_id')
        .lean();
      const anyActive = await TrackingSession.hasActiveSession(employeeId);

      const punchOutLocation = serialized.punchOut.location;
      if (punchOutLocation && punchOutLocation.latitude != null && punchOutLocation.longitude != null) {
        await trackingService.recordFix(employeeId, {
          latitude: punchOutLocation.latitude,
          longitude: punchOutLocation.longitude,
          accuracy: punchOutLocation.accuracy || 0,
          altitude: null,
          heading: null,
          speed: null,
          address: punchOutLocation.address || '',
          deviceInfo: updated.deviceInfo || {},
          timestamp: punchOutLocation.capturedAt || serialized.punchOutTime,
          trackingSource: 'attendance',
          attendanceSessionId: updated._id,
          sessionId: loginSession ? loginSession._id : null,
          trackingStatus: anyActive ? 'Active' : 'Inactive',
        });
      }

      await User.findByIdAndUpdate(employeeId, { trackingEnabled: anyActive });

      const io = req.app.get('io');
      if (io) {
        io.to('tracking-admins').emit('tracking:stop', {
          employeeId,
          employee: serialized.employee,
          timestamp: serialized.punchOutTime,
          trackingStatus: anyActive ? 'Active' : 'Inactive',
          source: 'attendance',
          attendanceId: updated._id,
          loginTrackingContinues: !!loginSession,
        });
      }
    } catch (trackErr) {
      console.error('Tracking stop integration error:', trackErr.message);
    }

    return res.json({
      success: true,
      message: 'Punched out successfully.',
      attendance: serialized,
    });
  } catch (err) {
    removeLocalFile(req.file);
    return next(err);
  }
};

// ---------------------------------------------------------------------------
// GET /api/attendance/today
// ---------------------------------------------------------------------------
const getToday = async (req, res, next) => {
  try {
    const employeeId = req.user._id;
    const { start, end, dateKey } = getDayInfo();

    const record = await Attendance.findOne({
      employeeId,
      $or: [{ dateKey }, { punchInTime: { $gte: start, $lt: end } }],
    }).sort({ punchInTime: -1 });

    const attendance = serialize(record);
    return res.json({
      success: true,
      status: attendance ? attendance.status : 'not-punched-in',
      attendance,
    });
  } catch (err) {
    return next(err);
  }
};

// ---------------------------------------------------------------------------
// GET /api/attendance/history
// ---------------------------------------------------------------------------
const getHistory = async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const skip = (page - 1) * limit;

    const privileged = isPrivileged(req.user);
    const includeAbsent = req.query.includeAbsent === 'true' || req.query.includeAbsent === '1';
    const absentOnly = req.query.status === 'absent';

    const query = {};
    let scopeEmployeeIds = null;

    if (!privileged) {
      query.employeeId = req.user._id;
      scopeEmployeeIds = [String(req.user._id)];
    } else if (req.query.employeeId && mongoose.Types.ObjectId.isValid(req.query.employeeId)) {
      query.employeeId = req.query.employeeId;
      scopeEmployeeIds = [String(req.query.employeeId)];
    }

    if (req.query.status && ['punched-in', 'punched-out'].includes(req.query.status)) {
      query.status = req.query.status;
    }

    if (req.query.fromDate || req.query.toDate) {
      query.punchInTime = {};
      if (req.query.fromDate) {
        const from = new Date(req.query.fromDate);
        if (!Number.isNaN(from.getTime())) {
          from.setHours(0, 0, 0, 0);
          query.punchInTime.$gte = from;
        }
      }
      if (req.query.toDate) {
        const to = new Date(req.query.toDate);
        if (!Number.isNaN(to.getTime())) {
          to.setHours(23, 59, 59, 999);
          query.punchInTime.$lte = to;
        }
      }
      if (!Object.keys(query.punchInTime).length) delete query.punchInTime;
    }

    if (privileged && req.query.search) {
      const rx = new RegExp(escapeRegex(String(req.query.search).slice(0, 60)), 'i');
      const matchedUsers = await User.find(
        { $or: [{ firstName: rx }, { lastName: rx }, { email: rx }] },
        '_id'
      ).limit(100);
      const ids = matchedUsers.map((u) => u._id);
      if (query.employeeId) {
        query.$and = [{ employeeId: query.employeeId }, { employeeId: { $in: ids } }];
        delete query.employeeId;
        scopeEmployeeIds = scopeEmployeeIds.filter((id) => ids.map(String).includes(id));
      } else {
        query.employeeId = { $in: ids };
        scopeEmployeeIds = ids.map(String);
      }
    }

    let records = [];
    let total = 0;

    if (!absentOnly) {
      [total, records] = await Promise.all([
        Attendance.countDocuments(query),
        Attendance.find(query)
          .populate('employeeId', 'firstName lastName email photo')
          .sort({ punchInTime: -1 })
          .skip(includeAbsent ? 0 : skip)
          .limit(includeAbsent ? 10000 : limit),
      ]);
    }

    let serialized = records.map(serialize);

    // Merge derived Z (absent) days when requested. These are computed from the
    // centralized status service and never persisted as duplicate records.
    if (includeAbsent && !['punched-in', 'punched-out'].includes(req.query.status)) {
      const todayKey = dateKeyInTz(new Date());
      let fromKey = parseDateKey(req.query.fromDate);
      let toKey = parseDateKey(req.query.toDate);
      if (!fromKey && !toKey) {
        toKey = todayKey;
        fromKey = addDaysToKey(todayKey, -29);
      } else {
        if (!fromKey) fromKey = toKey;
        if (!toKey) toKey = todayKey;
      }
      if (fromKey > toKey) {
        const swap = fromKey;
        fromKey = toKey;
        toKey = swap;
      }

      if (scopeEmployeeIds === null) {
        const users = await User.find({ status: { $ne: 'Deleted' } }).select('_id').limit(200).lean();
        scopeEmployeeIds = users.map((user) => String(user._id));
      }

      if (scopeEmployeeIds.length) {
        const statusResult = await getAttendanceStatuses({
          employeeIds: scopeEmployeeIds,
          fromDate: fromKey,
          toDate: toKey,
        });
        const empById = {};
        (statusResult.employees || []).forEach((employee) => {
          empById[employee._id] = employee;
        });

        const absentRecords = [];
        Object.keys(statusResult.days || {}).forEach((dateKey) => {
          const byEmployee = statusResult.days[dateKey] || {};
          Object.keys(byEmployee).forEach((empId) => {
            const entry = byEmployee[empId];
            if (!entry || entry.status !== 'Z') return;
            const emp = empById[empId] || {};
            absentRecords.push({
              id: `absent:${empId}:${dateKey}`,
              employeeId: empId,
              employee: emp._id
                ? {
                    _id: emp._id,
                    id: emp._id,
                    firstName: emp.firstName,
                    lastName: emp.lastName,
                    email: emp.email,
                    photo: emp.photo || null,
                  }
                : undefined,
              date: `${dateKey}T00:00:00.000Z`,
              dateKey,
              status: 'absent',
              attendanceStatus: 'Z',
              isDerived: true,
              punchInTime: null,
              punchOutTime: null,
              totalWorkingMinutes: 0,
              totalWorkingHours: '00:00',
              punchIn: null,
              punchOut: null,
              verificationStatus: 'derived',
              autoPunchOut: false,
              deviceInfo: {},
            });
          });
        });
        serialized = serialized.concat(absentRecords);
      }
    }

    if (includeAbsent) {
      serialized.sort((a, b) => {
        const ta = new Date(a.punchInTime || a.date).getTime();
        const tb = new Date(b.punchInTime || b.date).getTime();
        return tb - ta;
      });
      total = serialized.length;
      serialized = serialized.slice(skip, skip + limit);
    }

    return res.json({
      success: true,
      records: serialized,
      pagination: {
        currentPage: page,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        totalItems: total,
        itemsPerPage: limit,
      },
    });
  } catch (err) {
    return next(err);
  }
};

// ---------------------------------------------------------------------------
// GET /api/attendance/my-attendance (legacy alias used by older builds)
// ---------------------------------------------------------------------------
const getMyAttendance = async (req, res, next) => {
  try {
    const records = await Attendance.find({ employeeId: req.user._id })
      .sort({ punchInTime: -1 })
      .limit(30);
    return res.json({ success: true, attendanceRecords: records.map(serialize) });
  } catch (err) {
    return next(err);
  }
};

// ---------------------------------------------------------------------------
// GET /api/attendance/current-location (legacy alias)
// ---------------------------------------------------------------------------
const getCurrentLocation = async (req, res, next) => {
  try {
    const latest = await Attendance.findOne({ employeeId: req.user._id })
      .sort({ punchInTime: -1 })
      .select('punchInLocation status punchInTime punchOutTime');

    if (!latest) {
      return res.json({ success: true, hasLocation: false });
    }

    return res.json({
      success: true,
      hasLocation: !!latest.punchInLocation,
      punchInLocation: latest.punchInLocation || null,
      status: latest.status,
      punchInTime: latest.punchInTime,
      punchOutTime: latest.punchOutTime || null,
    });
  } catch (err) {
    return next(err);
  }
};

// ---------------------------------------------------------------------------
// GET /api/attendance/:id
// ---------------------------------------------------------------------------
const getById = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      throw new HttpError(400, 'Invalid attendance id.');
    }

    const record = await Attendance.findById(req.params.id).populate(
      'employeeId',
      'firstName lastName email photo'
    );
    if (!record) throw new HttpError(404, 'Attendance record not found.');

    const ownerId = String(record.employeeId && record.employeeId._id ? record.employeeId._id : record.employeeId);
    if (ownerId !== String(req.user._id) && !isPrivileged(req.user)) {
      throw new HttpError(403, 'You do not have access to this attendance record.');
    }

    return res.json({ success: true, attendance: serialize(record) });
  } catch (err) {
    return next(err);
  }
};

// ---------------------------------------------------------------------------
// GET /api/attendance/:id/selfie/:type  (type = in | out)
// Streams the image only to the owner or a privileged reviewer, so raw storage
// references are never exposed to the client.
// ---------------------------------------------------------------------------
const getSelfie = async (req, res, next) => {
  try {
    const { id, type } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new HttpError(400, 'Invalid attendance id.');
    }
    if (!['in', 'out'].includes(type)) {
      throw new HttpError(400, 'Invalid selfie type.');
    }

    const record = await Attendance.findById(id).select(
      'employeeId punchInSelfie punchOutSelfie'
    );
    if (!record) throw new HttpError(404, 'Attendance record not found.');

    const ownerId = String(record.employeeId);
    if (ownerId !== String(req.user._id) && !isPrivileged(req.user)) {
      throw new HttpError(403, 'You do not have access to this selfie.');
    }

    const ref = type === 'in' ? record.punchInSelfie : record.punchOutSelfie;
    if (!ref) throw new HttpError(404, 'Selfie not found for this record.');

    if (/^https?:\/\//i.test(ref)) {
      // Proxy remote (Cloudinary) storage server-side so the raw storage URL is
      // never leaked to the browser and this endpoint remains the single
      // authorised gateway for the image (owner or privileged reviewer only).
      try {
        const { data: stream, headers } = await axios.get(ref, {
          responseType: 'stream',
          timeout: 20000,
        });
        if (headers['content-type']) {
          res.set('Content-Type', headers['content-type']);
        }
        res.set('Cache-Control', 'private, max-age=300');
        stream.pipe(res);
        stream.on('error', (err) => {
          if (!res.headersSent) next(err);
        });
      } catch {
        return next(new HttpError(404, 'Selfie is no longer available.'));
      }
      return;
    }

    const safeName = path.basename(ref);
    const absolute = path.join(attendanceUpload.UPLOAD_DIR, safeName);
    if (!fs.existsSync(absolute)) {
      throw new HttpError(404, 'Selfie file is no longer available.');
    }

    res.set('Cache-Control', 'private, max-age=300');
    return res.sendFile(absolute);
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  punchIn,
  punchOut,
  getToday,
  getHistory,
  getMyAttendance,
  getCurrentLocation,
  getById,
  getSelfie,
  ACCURACY_THRESHOLD,
};
