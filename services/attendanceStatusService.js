/**
 * Centralized attendance-status service.
 *
 * Single source of truth for the derived day status of every employee:
 *   P  - present (attendance punch or daily report exists)
 *   Z  - absent / leave (completed working day with no attendance and no approved leave)
 *   L  - approved leave
 *   H  - company holiday
 *   W  - weekly off (Sunday / configured weekend / shift non-working day)
 *   PENDING - today, no attendance yet (never marked Z prematurely)
 *   FUTURE  - future date
 *   NONE    - before joining date or after termination date
 *
 * Status is DERIVED on read, never stored. That makes the calculation
 * idempotent, race-free and self-correcting when attendance data changes later.
 * All date calculations use the configured company timezone.
 */

const Attendance = require('../models/Attendance');
const Report = require('../models/Report');
const Leave = require('../models/Leave');
const Holiday = require('../models/Holiday');
const Saturday = require('../models/Saturday');
const Offboarding = require('../models/Offboarding');
const User = require('../models/User');
const { ShiftAssignment } = require('../models/Shift');

const pad = (value) => String(value).padStart(2, '0');
const MAX_RANGE_DAYS = 400;

const getCompanyTimezone = () => process.env.COMPANY_TIMEZONE || 'Asia/Kolkata';

/** YYYY-MM-DD for an instant in the company timezone. */
const dateKeyInTz = (value, timezone = getCompanyTimezone()) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const map = {};
    parts.forEach((part) => {
      map[part.type] = part.value;
    });
    if (!map.year || !map.month || !map.day) return null;
    return `${map.year}-${map.month}-${map.day}`;
  } catch {
    const y = date.getUTCFullYear();
    const m = date.getUTCMonth() + 1;
    const d = date.getUTCDate();
    return `${y}-${pad(m)}-${pad(d)}`;
  }
};

/** Parse YYYY-MM-DD strictly. Returns null for invalid input. */
const parseDateKey = (value) => {
  if (!value) return null;
  const key = String(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return null;
  const [y, m, d] = key.split('-').map(Number);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() !== m - 1 ||
    probe.getUTCDate() !== d
  ) {
    return null;
  }
  return key;
};

const addDaysToKey = (key, days) => {
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
};

/** Weekday of a YYYY-MM-DD key (0 = Sunday ... 6 = Saturday). */
const weekdayOfKey = (key) => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
};

const listDateKeys = (startKey, endKey) => {
  const keys = [];
  let current = startKey;
  let guard = 0;
  while (current <= endKey && guard < MAX_RANGE_DAYS) {
    keys.push(current);
    current = addDaysToKey(current, 1);
    guard += 1;
  }
  return keys;
};

const formatMinutes = (minutes) => {
  if (minutes === null || minutes === undefined) return null;
  const total = Math.max(0, Math.round(Number(minutes) || 0));
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
};

/** Normalize a "H:MM" / "HH:MM:SS" report workingHours string to minutes. */
const hoursTextToMinutes = (value) => {
  if (!value) return 0;
  const parts = String(value).split(':').map(Number);
  if (parts.some((part) => Number.isNaN(part))) return 0;
  return Math.max(0, Math.round((parts[0] || 0) * 60 + (parts[1] || 0)));
};

/** Normalize any hours string to HH:MM (or 00:00). */
const normalizeHoursText = (value) => {
  if (!value) return '00:00';
  const minutes = hoursTextToMinutes(value);
  return formatMinutes(minutes) || '00:00';
};

const rangeFromYearMonth = (year, month) => {
  const y = Number(year);
  const m = Number(month);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) return null;
  const startKey = `${y}-${pad(m)}-01`;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const endKey = `${y}-${pad(m)}-${pad(lastDay)}`;
  return { startKey, endKey };
};

const resolveDateRange = ({ year, month, fromDate, toDate, now = new Date(), timezone }) => {
  const tz = timezone || getCompanyTimezone();
  const todayKey = dateKeyInTz(now, tz);

  if (year && month) {
    const range = rangeFromYearMonth(year, month);
    if (range) return { ...range, todayKey, timezone: tz };
  }

  let startKey = parseDateKey(fromDate);
  let endKey = parseDateKey(toDate);

  if (!startKey && !endKey) {
    // Default: current month.
    const [y, m] = todayKey.split('-').map(Number);
    const range = rangeFromYearMonth(y, m);
    return { ...range, todayKey, timezone: tz };
  }
  if (!startKey) startKey = endKey;
  if (!endKey) endKey = startKey;
  if (startKey > endKey) {
    const temp = startKey;
    startKey = endKey;
    endKey = temp;
  }
  // Clamp to a safe maximum window.
  const maxKeys = listDateKeys(startKey, addDaysToKey(startKey, MAX_RANGE_DAYS - 1));
  const lastAllowed = maxKeys[maxKeys.length - 1];
  if (endKey > lastAllowed) endKey = lastAllowed;
  return { startKey, endKey, todayKey, timezone: tz };
};

const findShiftForEmployee = (assignments, employeeId, dateKey) =>
  assignments.find(
    (assignment) =>
      String(assignment.employee) === String(employeeId) &&
      assignment.isActive !== false &&
      (!assignment.effectiveFrom ||
        dateKeyInTz(assignment.effectiveFrom) <= dateKey) &&
      (!assignment.effectiveTo || dateKeyInTz(assignment.effectiveTo) >= dateKey)
  );

/**
 * Compute derived day statuses for a set of employees over a date range.
 *
 * @param {Object} options
 * @param {string[]} options.employeeIds - user ids to include
 * @param {string} [options.startDate] - YYYY-MM-DD
 * @param {string} [options.endDate] - YYYY-MM-DD
 * @param {number} [options.year]
 * @param {number} [options.month]
 * @param {Date} [options.now]
 * @param {string} [options.timezone]
 */
const getAttendanceStatuses = async ({
  employeeIds = [],
  year,
  month,
  fromDate,
  toDate,
  now = new Date(),
  timezone,
} = {}) => {
  const range = resolveDateRange({ year, month, fromDate, toDate, now, timezone });
  const { startKey, endKey, todayKey, timezone: tz } = range;
  const uniqueIds = [...new Set(employeeIds.filter(Boolean).map(String))];

  const emptyResult = {
    success: true,
    timezone: tz,
    range: { startDate: startKey, endDate: endKey, today: todayKey },
    employees: [],
    days: {},
    summaries: {},
  };

  if (!uniqueIds.length) return emptyResult;

  const keys = listDateKeys(startKey, endKey);
  const queryStart = new Date(`${startKey}T00:00:00.000Z`);
  queryStart.setUTCDate(queryStart.getUTCDate() - 1);
  const queryEnd = new Date(`${endKey}T23:59:59.999Z`);
  queryEnd.setUTCDate(queryEnd.getUTCDate() + 2);

  const [
    employees,
    attendanceRecords,
    reports,
    leaves,
    holidays,
    weekendSaturdays,
    shiftAssignments,
    offboardings,
  ] = await Promise.all([
    User.find({ _id: { $in: uniqueIds } })
      .select('firstName lastName email photo joiningDate status role employeeCode')
      .lean(),
    Attendance.find({
      employeeId: { $in: uniqueIds },
      $or: [
        { dateKey: { $gte: startKey, $lte: endKey } },
        { punchInTime: { $gte: queryStart, $lt: queryEnd } },
      ],
    }).lean(),
    Report.find({
      employee: { $in: uniqueIds },
      date: { $gte: startKey, $lte: endKey },
    }).lean(),
    Leave.find({
      employee: { $in: uniqueIds },
      status: 'Approved',
      startDate: { $lte: queryEnd },
      endDate: { $gte: queryStart },
    }).lean(),
    Holiday.find({ date: { $gte: queryStart, $lte: queryEnd } }).lean(),
    Saturday.find({ isWeekend: true, date: { $gte: queryStart, $lte: queryEnd } }).lean(),
    ShiftAssignment.find({ employee: { $in: uniqueIds }, isActive: true })
      .populate('shift', 'workingDays name')
      .lean(),
    Offboarding.find({ employee: { $in: uniqueIds }, status: { $ne: 'Cancelled' } })
      .select('employee lastWorkingDate')
      .lean(),
  ]);

  // --- indexes -------------------------------------------------------------
  const attendanceByKey = new Map();
  attendanceRecords.forEach((record) => {
    const empId = String(record.employeeId);
    const key = parseDateKey(record.dateKey) || dateKeyInTz(record.punchInTime, tz);
    if (!key) return;
    const mapKey = `${empId}|${key}`;
    const existing = attendanceByKey.get(mapKey);
    // Prefer a closed session over an open one.
    if (!existing || (!existing.punchOutTime && record.punchOutTime)) {
      attendanceByKey.set(mapKey, record);
    }
  });

  const reportByKey = new Map();
  reports.forEach((report) => {
    const empId = String(report.employee && report.employee._id ? report.employee._id : report.employee);
    const key = parseDateKey(report.date);
    if (!key) return;
    const mapKey = `${empId}|${key}`;
    if (!reportByKey.has(mapKey)) reportByKey.set(mapKey, report);
  });

  const leaveByKey = new Map();
  leaves.forEach((leave) => {
    const empId = String(leave.employee && leave.employee._id ? leave.employee._id : leave.employee);
    const startLeaveKey = dateKeyInTz(leave.startDate, tz);
    const endLeaveKey = dateKeyInTz(leave.endDate, tz) || startLeaveKey;
    if (!startLeaveKey) return;
    let cursor = startLeaveKey;
    let guard = 0;
    while (cursor <= endLeaveKey && guard < MAX_RANGE_DAYS) {
      if (cursor >= startKey && cursor <= endKey) {
        const mapKey = `${empId}|${cursor}`;
        if (!leaveByKey.has(mapKey)) {
          leaveByKey.set(mapKey, {
            leaveType: leave.leaveType,
            status: leave.status,
            isHalfDay:
              leave.is_half_day === '1' ||
              leave.is_half_day === 1 ||
              leave.is_half_day === true ||
              leave.isHalfDay === true,
          });
        }
      }
      cursor = addDaysToKey(cursor, 1);
      guard += 1;
    }
  });

  const holidayByKey = new Map();
  holidays.forEach((holiday) => {
    const key = dateKeyInTz(holiday.date, tz);
    if (key) holidayByKey.set(key, holiday);
  });

  const weekendSaturdayKeys = new Set();
  weekendSaturdays.forEach((saturday) => {
    const key = dateKeyInTz(saturday.date, tz);
    if (key) weekendSaturdayKeys.add(key);
  });

  const terminationByEmployee = new Map();
  offboardings.forEach((offboarding) => {
    const empId = String(offboarding.employee);
    const key = dateKeyInTz(offboarding.lastWorkingDate, tz);
    if (!key) return;
    const existing = terminationByEmployee.get(empId);
    if (!existing || key > existing) terminationByEmployee.set(empId, key);
  });

  const employeeFields = employees.map((employee) => ({
    _id: String(employee._id),
    firstName: employee.firstName,
    lastName: employee.lastName,
    email: employee.email,
    photo: employee.photo || null,
    role: employee.role,
    status: employee.status,
    employeeCode: employee.employeeCode || null,
    joiningDate: employee.joiningDate || null,
    joiningDateKey: employee.joiningDate ? dateKeyInTz(employee.joiningDate, tz) : null,
  }));

  const days = {};
  const summaries = {};

  employeeFields.forEach((employee) => {
    const empId = employee._id;
    const terminationKey = terminationByEmployee.get(empId) || null;
    const summary = {
      presentDays: 0,
      halfDays: 0,
      absentDays: 0,
      leaveDays: 0,
      holidayDays: 0,
      weeklyOffDays: 0,
      extraWorkingDays: 0,
      workingDays: 0,
      totalWorkingMinutes: 0,
      totalWorkingHours: '00:00',
      attendancePercentage: 0,
    };

    keys.forEach((key) => {
      const weekday = weekdayOfKey(key);
      const holiday = holidayByKey.get(key) || null;
      const leave = leaveByKey.get(`${empId}|${key}`) || null;

      const assignment = findShiftForEmployee(shiftAssignments, empId, key);
      const shiftWorkingDays =
        assignment &&
        assignment.shift &&
        Array.isArray(assignment.shift.workingDays) &&
        assignment.shift.workingDays.length > 0
          ? assignment.shift.workingDays
          : null;

      const isWeeklyOff = shiftWorkingDays
        ? !shiftWorkingDays.includes(weekday)
        : weekday === 0 || weekendSaturdayKeys.has(key);

      const attendance = attendanceByKey.get(`${empId}|${key}`) || null;
      const report = reportByKey.get(`${empId}|${key}`) || null;

      let status = 'NONE';
      let workingHours = null;
      let workingMinutes = 0;
      const entry = {
        date: key,
        employeeId: empId,
        status,
        label: '',
        workingHours,
        workingMinutes,
        isAbsent: false,
        hasAttendance: false,
        hasReport: false,
        isOpen: false,
        isExtraWorking: false,
        leaveType: null,
        holidayName: null,
      };

      if (employee.joiningDateKey && key < employee.joiningDateKey) {
        entry.status = 'NONE';
        entry.label = '';
      } else if (terminationKey && key > terminationKey) {
        entry.status = 'NONE';
        entry.label = '';
      } else if (attendance || report) {
        entry.status = 'P';
        entry.label = 'P';
        entry.hasAttendance = !!attendance;
        entry.hasReport = !!report;
        entry.isOpen = !!(attendance && !attendance.punchOutTime);
        entry.isExtraWorking = !!(holiday || isWeeklyOff);

        let minutes = null;
        if (report && report.workingHours) {
          minutes = hoursTextToMinutes(report.workingHours);
        } else if (attendance) {
          if (attendance.totalWorkingMinutes !== undefined && attendance.totalWorkingMinutes !== null) {
            minutes = attendance.totalWorkingMinutes;
          } else if (attendance.punchOutTime && attendance.punchInTime) {
            minutes = Math.max(
              0,
              Math.round((new Date(attendance.punchOutTime) - new Date(attendance.punchInTime)) / 60000)
            );
          } else {
            minutes = 0;
          }
        }
        minutes = Math.max(0, Math.round(minutes || 0));
        entry.workingMinutes = minutes;
        entry.workingHours = formatMinutes(minutes) || '00:00';
        if (attendance) {
          entry.attendanceRecordId = String(attendance._id);
          entry.punchInTime = attendance.punchInTime || null;
          entry.punchOutTime = attendance.punchOutTime || null;
        }
        if (report) {
          entry.reportId = String(report._id);
        }

        if (entry.isExtraWorking) {
          summary.extraWorkingDays += 1;
          summary.totalWorkingMinutes += minutes;
        } else {
          summary.workingDays += 1;
          summary.totalWorkingMinutes += minutes;
          if (minutes >= 480) {
            summary.presentDays += 1;
          } else if (minutes >= 240) {
            summary.halfDays += 1;
          } else {
            summary.presentDays += 1;
          }
        }
      } else if (leave) {
        entry.status = 'L';
        entry.label = leave.isHalfDay ? 'H' : 'L';
        entry.leaveType = leave.leaveType;
        entry.isAbsent = false;
        entry.workingHours = '00:00';
        summary.leaveDays += leave.isHalfDay ? 0.5 : 1;
      } else if (holiday) {
        entry.status = 'H';
        entry.label = 'H';
        entry.holidayName = holiday.name;
        entry.workingHours = '00:00';
        summary.holidayDays += 1;
      } else if (isWeeklyOff) {
        entry.status = 'W';
        entry.label = 'W';
        entry.workingHours = '00:00';
        summary.weeklyOffDays += 1;
      } else if (key > todayKey) {
        entry.status = 'FUTURE';
        entry.label = '';
      } else if (key === todayKey) {
        // Today's attendance is never marked absent before the day is over.
        entry.status = 'PENDING';
        entry.label = '';
      } else {
        entry.status = 'Z';
        entry.label = 'Z';
        entry.isAbsent = true;
        entry.workingHours = '00:00';
        entry.workingMinutes = 0;
        summary.absentDays += 1;
      }

      if (!days[key]) days[key] = {};
      days[key][empId] = entry;
    });

    const presentEquivalent = summary.presentDays + summary.halfDays * 0.5;
    const applicable = presentEquivalent + summary.absentDays + summary.leaveDays;
    summary.totalWorkingHours = formatMinutes(summary.totalWorkingMinutes) || '00:00';
    summary.attendancePercentage =
      applicable > 0 ? Math.round((presentEquivalent / applicable) * 1000) / 10 : 0;

    summaries[empId] = summary;
  });

  return {
    success: true,
    timezone: tz,
    range: { startDate: startKey, endDate: endKey, today: todayKey },
    employees: employeeFields,
    days,
    summaries,
  };
};

/**
 * Idempotent historical reconciliation over a date range.
 * Because statuses are derived from the live attendance data there is nothing
 * to write; this function simply computes the authoritative result for the
 * range and returns counts (safe to run repeatedly, never duplicates records).
 */
const reconcileRange = async (options) => {
  const result = await getAttendanceStatuses(options);
  let absentEntries = 0;
  let presentEntries = 0;
  Object.values(result.days).forEach((byEmployee) => {
    Object.values(byEmployee).forEach((entry) => {
      if (entry.status === 'Z') absentEntries += 1;
      if (entry.status === 'P') presentEntries += 1;
    });
  });
  return {
    success: true,
    timezone: result.timezone,
    range: result.range,
    absentEntries,
    presentEntries,
  };
};

module.exports = {
  getCompanyTimezone,
  dateKeyInTz,
  parseDateKey,
  addDaysToKey,
  formatMinutes,
  normalizeHoursText,
  resolveDateRange,
  getAttendanceStatuses,
  reconcileRange,
};
