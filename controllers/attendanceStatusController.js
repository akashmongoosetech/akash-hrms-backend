const mongoose = require('mongoose');
const User = require('../models/User');
const { getAttendanceStatuses } = require('../services/attendanceStatusService');

const PRIVILEGED_ROLES = ['HR', 'Manager', 'Admin', 'SuperAdmin'];
const isPrivileged = (user) => !!user && PRIVILEGED_ROLES.includes(user.role);

/**
 * GET /api/attendance/calendar-status
 *
 * Query:
 *   year, month (1-12)  OR  fromDate, toDate (YYYY-MM-DD)
 *   employeeId (optional; privileged users only, or own id for employees)
 *   role / status (optional; privileged users, when employeeId is omitted)
 *
 * Returns the derived day statuses (P / Z / L / H / W / PENDING / FUTURE /
 * NONE), working hours and monthly summaries used by both the Event Calendar
 * and the Statistics section.
 */
const getCalendarStatus = async (req, res, next) => {
  try {
    const privileged = isPrivileged(req.user);
    const employeeIdParam = req.query.employeeId;

    let employeeIds = [];

    if (employeeIdParam !== undefined && employeeIdParam !== '') {
      if (!mongoose.Types.ObjectId.isValid(employeeIdParam)) {
        return res.status(400).json({ message: 'Invalid employee id.' });
      }
      if (!privileged && String(employeeIdParam) !== String(req.user._id)) {
        return res.status(403).json({ message: 'You can only view your own attendance.' });
      }
      employeeIds = [String(employeeIdParam)];
    } else if (privileged) {
      const query = { status: { $ne: 'Deleted' } };
      if (req.query.role && ['Employee', 'Admin', 'SuperAdmin', 'HR', 'Manager'].includes(req.query.role)) {
        query.role = req.query.role;
      }
      if (req.query.status && ['Active', 'Inactive', 'Deleted'].includes(req.query.status)) {
        query.status = req.query.status;
      }
      const users = await User.find(query).select('_id').limit(1000).lean();
      employeeIds = users.map((user) => String(user._id));
    } else {
      employeeIds = [String(req.user._id)];
    }

    const result = await getAttendanceStatuses({
      employeeIds,
      year: req.query.year,
      month: req.query.month,
      fromDate: req.query.fromDate,
      toDate: req.query.toDate,
    });

    return res.json(result);
  } catch (err) {
    return next(err);
  }
};

module.exports = { getCalendarStatus };
