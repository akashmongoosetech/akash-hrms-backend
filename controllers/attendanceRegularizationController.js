const mongoose = require('mongoose');
const AttendanceRegularization = require('../models/AttendanceRegularization');
const Attendance = require('../models/Attendance');
const User = require('../models/User');
const { notifyUsers, notifySpecificUser, getUserIdsByRoles, getManagerIdsForEmployee } = require('./notificationController');

const formatDate = (value) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
};

// Employee requests attendance regularization
const requestRegularization = async (req, res) => {
  try {
    const { date, type, requestedPunchIn, requestedPunchOut, requestedLocation, reason } = req.body;
    const employeeId = req.user._id;

    // Validate required fields
    if (!date || !type || !reason) {
      return res.status(400).json({ message: 'Date, type, and reason are required' });
    }

    if (!['missed_punch_in', 'missed_punch_out', 'wrong_time', 'location_correction'].includes(type)) {
      return res.status(400).json({ message: 'Invalid regularization type' });
    }

    // Check if regularization already exists for this date and type
    const existing = await AttendanceRegularization.findOne({
      employee: employeeId,
      date: new Date(date),
      type,
      status: { $in: ['Pending', 'Approved'] }
    });
    if (existing) {
      return res.status(409).json({ message: 'A regularization request already exists for this date and type' });
    }

    // Handle file upload
    let supportingDocument = null;
    if (req.file) {
      supportingDocument = req.file.path;
    }

    const regularization = new AttendanceRegularization({
      employee: employeeId,
      date: new Date(date),
      type,
      requestedPunchIn: requestedPunchIn ? new Date(requestedPunchIn) : undefined,
      requestedPunchOut: requestedPunchOut ? new Date(requestedPunchOut) : undefined,
      requestedLocation,
      reason,
      supportingDocument,
    });

    await regularization.save();

    // Notify admins and managers
    const applicantName = `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || 'Employee';
    const dateLabel = formatDate(regularization.date);
    const managerIds = await getManagerIdsForEmployee(employeeId);
    const adminIds = await getUserIdsByRoles(['Admin', 'SuperAdmin']);
    const recipients = [...adminIds, ...managerIds];

    if (recipients.length) {
      await notifyUsers({
        recipients,
        exclude: employeeId,
        type: 'attendance_regularization_requested',
        title: 'New Attendance Regularization Request',
        message: `${applicantName} has requested attendance regularization for ${dateLabel}.`,
        data: {
          action: 'requested',
          regularizationId: regularization._id,
          type: regularization.type,
          date: regularization.date,
          reason: regularization.reason,
          employeeId,
          employeeName: applicantName,
          link: '/attendance-regularization',
        },
        actor: req.user,
        entityType: 'AttendanceRegularization',
        entityId: regularization._id,
        io: req.app.get('io'),
        pushTitle: '📋 New Regularization Request',
        pushUrl: '/attendance-regularization',
      });
    }

    // Emit for real-time updates
    const io = req.app.get('io');
    if (io) io.emit('attendance-regularization-created', regularization);

    res.status(201).json({ message: 'Regularization request submitted successfully', regularization });
  } catch (err) {
    console.error('requestRegularization error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Get regularization requests (with filters)
const getRegularizations = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    let query = {};

    // Employees see only their own requests
    if (req.user.role === 'Employee') {
      query.employee = req.user._id;
    } else if (req.query.employeeId && mongoose.Types.ObjectId.isValid(req.query.employeeId)) {
      query.employee = req.query.employeeId;
    }

    if (req.query.status && ['Pending', 'Approved', 'Rejected'].includes(req.query.status)) {
      query.status = req.query.status;
    }

    if (req.query.fromDate || req.query.toDate) {
      query.date = {};
      if (req.query.fromDate) {
        const from = new Date(req.query.fromDate);
        from.setHours(0, 0, 0, 0);
        query.date.$gte = from;
      }
      if (req.query.toDate) {
        const to = new Date(req.query.toDate);
        to.setHours(23, 59, 59, 999);
        query.date.$lte = to;
      }
    }

    const [total, regularizations] = await Promise.all([
      AttendanceRegularization.countDocuments(query),
      AttendanceRegularization.find(query)
        .populate('employee', 'firstName lastName email photo employeeCode')
        .populate('reviewedBy', 'firstName lastName')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
    ]);

    res.json({
      regularizations,
      pagination: {
        currentPage: page,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        totalItems: total,
        itemsPerPage: limit,
      },
    });
  } catch (err) {
    console.error('getRegularizations error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Get single regularization by ID
const getRegularizationById = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid regularization ID' });
    }

    const regularization = await AttendanceRegularization.findById(req.params.id)
      .populate('employee', 'firstName lastName email photo employeeCode')
      .populate('reviewedBy', 'firstName lastName');

    if (!regularization) return res.status(404).json({ message: 'Regularization not found' });

    // Check authorization
    const isOwner = regularization.employee._id.toString() === req.user._id.toString();
    const isPrivileged = ['Admin', 'SuperAdmin', 'Manager', 'HR'].includes(req.user.role);
    if (!isOwner && !isPrivileged) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    res.json({ regularization });
  } catch (err) {
    console.error('getRegularizationById error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Approve/Reject regularization (Admin, HR, Manager)
const updateRegularizationStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, comments } = req.body;

    if (!['Approved', 'Rejected'].includes(status)) {
      return res.status(400).json({ message: 'Invalid status. Must be Approved or Rejected' });
    }

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid regularization ID' });
    }

    const regularization = await AttendanceRegularization.findById(id)
      .populate('employee', 'firstName lastName email photo');
    if (!regularization) return res.status(404).json({ message: 'Regularization not found' });

    // Check authorization
    if (req.user.role === 'Manager') {
      const Team = require('../models/Team');
      const ownsRequest = await Team.exists({
        manager: req.user._id,
        status: 'Active',
        teamMembers: regularization.employee._id,
      });
      if (!ownsRequest) {
        return res.status(403).json({ message: 'Forbidden: this employee is not in your team' });
      }
    } else if (!['Admin', 'SuperAdmin', 'HR'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    if (regularization.status !== 'Pending') {
      return res.status(400).json({ message: 'Only pending requests can be reviewed' });
    }

    const oldStatus = regularization.status;
    regularization.status = status;
    regularization.reviewedBy = req.user._id;
    regularization.reviewedAt = new Date();
    if (comments) regularization.reviewComments = comments;

    // If approved, create/update attendance record
    if (status === 'Approved') {
      const session = await mongoose.startSession();
      session.startTransaction();

      try {
        // Find or create attendance record for the date
        const date = new Date(regularization.date);
        date.setHours(0, 0, 0, 0);
        const nextDay = new Date(date);
        nextDay.setDate(nextDay.getDate() + 1);

        let attendance = await Attendance.findOne({
          employeeId: regularization.employee._id,
          date: { $gte: date, $lt: nextDay },
        }).session(session);

        const requestedPunchIn = regularization.requestedPunchIn || 
          (attendance ? attendance.punchInTime : null);
        const requestedPunchOut = regularization.requestedPunchOut || 
          (attendance ? attendance.punchOutTime : null);

        if (!attendance) {
          attendance = new Attendance({
            employeeId: regularization.employee._id,
            date,
            dateKey: date.toISOString().split('T')[0],
            status: requestedPunchOut ? 'punched-out' : 'punched-in',
            verificationStatus: 'verified',
          });
        }

        if (regularization.type === 'missed_punch_in' || regularization.type === 'wrong_time') {
          attendance.punchInTime = regularization.requestedPunchIn || attendance.punchInTime;
          if (regularization.requestedLocation) {
            attendance.punchInLocation = regularization.requestedLocation;
          }
        }

        if (regularization.type === 'missed_punch_out' || regularization.type === 'wrong_time') {
          attendance.punchOutTime = regularization.requestedPunchOut || attendance.punchOutTime;
          if (regularization.requestedLocation) {
            attendance.punchOutLocation = regularization.requestedLocation;
          }
        }

        if (regularization.type === 'location_correction' && regularization.requestedLocation) {
          if (!attendance.punchInLocation) attendance.punchInLocation = regularization.requestedLocation;
          if (!attendance.punchOutLocation) attendance.punchOutLocation = regularization.requestedLocation;
        }

        // Calculate working minutes
        if (attendance.punchInTime && attendance.punchOutTime) {
          attendance.totalWorkingMinutes = Math.max(
            0,
            Math.round((new Date(attendance.punchOutTime) - new Date(attendance.punchInTime)) / 60000)
          );
        }

        regularization.originalAttendance = attendance._id;
        await attendance.save({ session });
        await regularization.save({ session });
        await session.commitTransaction();

        // Sync with legacy PunchTime collection
        const PunchTime = require('../models/PunchTime');
        if (attendance.punchInTime) {
          const start = new Date(attendance.punchInTime);
          start.setHours(0, 0, 0, 0);
          let punchTime = await PunchTime.findOne({
            employee: regularization.employee._id,
            punchOutTime: null,
            punchInTime: { $gte: start },
          }).sort({ punchInTime: -1 });

          if (!punchTime) {
            await PunchTime.create({ employee: regularization.employee._id, punchInTime: attendance.punchInTime });
          }
        }

        if (attendance.punchOutTime) {
          const start = new Date(attendance.punchOutTime);
          start.setHours(0, 0, 0, 0);
          const punchTime = await PunchTime.findOne({
            employee: regularization.employee._id,
            punchOutTime: null,
            punchInTime: { $gte: start },
          }).sort({ punchInTime: -1 });

          if (punchTime) {
            punchTime.punchOutTime = attendance.punchOutTime;
            punchTime.totalDuration = Math.max(0, new Date(attendance.punchOutTime) - new Date(punchTime.punchInTime));
            await punchTime.save();
          }
        }

      } catch (err) {
        await session.abortTransaction();
        throw err;
      } finally {
        session.endSession();
      }
    }

    await regularization.save();

    // Populate for response
    const updatedRegularization = await AttendanceRegularization.findById(id)
      .populate('employee', 'firstName lastName email photo')
      .populate('reviewedBy', 'firstName lastName');

    // Notify employee
    const reviewerName = `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || 'An administrator';
    const dateLabel = formatDate(regularization.date);

    const messageByStatus = {
      Approved: `Your attendance regularization request for ${dateLabel} has been approved by ${reviewerName}.`,
      Rejected: `Your attendance regularization request for ${dateLabel} has been rejected by ${reviewerName}.`,
    };

    await notifySpecificUser({
      userId: regularization.employee._id,
      actor: req.user,
      type: 'attendance_regularization_status',
      title: `Regularization ${status}`,
      message: messageByStatus[status],
      data: {
        action: 'status_updated',
        regularizationId: regularization._id,
        type: regularization.type,
        date: regularization.date,
        status,
        previousStatus: oldStatus,
        reviewerName,
        comments,
        link: '/attendance-regularization',
      },
      entityType: 'AttendanceRegularization',
      entityId: regularization._id,
      io: req.app.get('io'),
      pushTitle: status === 'Approved' ? '✅ Regularization Approved' : '❌ Regularization Rejected',
      pushUrl: '/attendance-regularization',
    });

    // Emit for real-time updates
    const io = req.app.get('io');
    if (io) io.emit('attendance-regularization-updated', updatedRegularization);

    res.json({ message: `Regularization ${status.toLowerCase()} successfully`, regularization: updatedRegularization });
  } catch (err) {
    console.error('updateRegularizationStatus error:', err);
    res.status(500).json({ message: 'Server error', error: err.message });
  }
};

// Cancel regularization request (employee can cancel their own pending request)
const cancelRegularization = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid regularization ID' });
    }

    const regularization = await AttendanceRegularization.findById(id);
    if (!regularization) return res.status(404).json({ message: 'Regularization not found' });

    // Only owner or admin can cancel
    if (regularization.employee.toString() !== req.user._id.toString() && 
        !['Admin', 'SuperAdmin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    if (regularization.status !== 'Pending') {
      return res.status(400).json({ message: 'Only pending requests can be cancelled' });
    }

    await AttendanceRegularization.findByIdAndDelete(id);

    const io = req.app.get('io');
    if (io) io.emit('attendance-regularization-deleted', id);

    res.json({ message: 'Regularization request cancelled successfully' });
  } catch (err) {
    console.error('cancelRegularization error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

module.exports = {
  requestRegularization,
  getRegularizations,
  getRegularizationById,
  updateRegularizationStatus,
  cancelRegularization,
};