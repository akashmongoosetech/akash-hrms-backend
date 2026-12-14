const mongoose = require('mongoose');
const { Shift, ShiftAssignment } = require('../models/Shift');
const User = require('../models/User');
const { notifyUsers, getUserIdsByRoles, getManagerIdsForEmployee } = require('./notificationController');

const formatTime = (timeStr) => {
  if (!timeStr) return '';
  return timeStr.slice(0, 5);
};

// Create a new shift
const createShift = async (req, res) => {
  try {
    const { name, description, startTime, endTime, gracePeriodMinutes, earlyDepartureMinutes, maxOvertimeMinutes, workingDays, isNightShift, color } = req.body;

    if (!name || !startTime || !endTime) {
      return res.status(400).json({ message: 'Name, start time, and end time are required' });
    }

    // Validate time format (HH:MM)
    const timeRegex = /^([01]?[0-9]|2[0-3]):[0-5][0-9]$/;
    if (!timeRegex.test(startTime) || !timeRegex.test(endTime)) {
      return res.status(400).json({ message: 'Invalid time format. Use HH:MM (24-hour)' });
    }

    // Check for duplicate shift name
    const existing = await Shift.findOne({ name: name.trim() });
    if (existing) {
      return res.status(409).json({ message: 'Shift with this name already exists' });
    }

    const shift = new Shift({
      name: name.trim(),
      description: description?.trim(),
      startTime: formatTime(startTime),
      endTime: formatTime(endTime),
      gracePeriodMinutes: gracePeriodMinutes || 15,
      earlyDepartureMinutes: earlyDepartureMinutes || 10,
      maxOvertimeMinutes: maxOvertimeMinutes || 120,
      workingDays: workingDays || [1, 2, 3, 4, 5], // Mon-Fri default
      isNightShift: isNightShift || false,
      color: color || '#3B82F6',
      createdBy: req.user._id,
    });

    await shift.save();

    res.status(201).json({ message: 'Shift created successfully', shift });
  } catch (err) {
    console.error('createShift error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Get all shifts
const getShifts = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    const query = {};
    if (req.query.isActive !== undefined) {
      query.isActive = req.query.isActive === 'true';
    }
    if (req.query.search) {
      query.name = { $regex: req.query.search, $options: 'i' };
    }

    const [total, shifts] = await Promise.all([
      Shift.countDocuments(query),
      Shift.find(query)
        .populate('createdBy', 'firstName lastName')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
    ]);

    res.json({
      shifts,
      pagination: {
        currentPage: page,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        totalItems: total,
        itemsPerPage: limit,
      },
    });
  } catch (err) {
    console.error('getShifts error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Get single shift by ID
const getShiftById = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid shift ID' });
    }

    const shift = await Shift.findById(req.params.id).populate('createdBy', 'firstName lastName');
    if (!shift) return res.status(404).json({ message: 'Shift not found' });

    res.json({ shift });
  } catch (err) {
    console.error('getShiftById error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Update shift
const updateShift = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid shift ID' });
    }

    const { name, description, startTime, endTime, gracePeriodMinutes, earlyDepartureMinutes, maxOvertimeMinutes, workingDays, isNightShift, color, isActive } = req.body;

    const shift = await Shift.findById(req.params.id);
    if (!shift) return res.status(404).json({ message: 'Shift not found' });

    // Validate time format if provided
    const timeRegex = /^([01]?[0-9]|2[0-3]):[0-5][0-9]$/;
    if (startTime && !timeRegex.test(startTime)) {
      return res.status(400).json({ message: 'Invalid start time format. Use HH:MM (24-hour)' });
    }
    if (endTime && !timeRegex.test(endTime)) {
      return res.status(400).json({ message: 'Invalid end time format. Use HH:MM (24-hour)' });
    }

    // Check for duplicate name if changed
    if (name && name !== shift.name) {
      const existing = await Shift.findOne({ name: name.trim() });
      if (existing) {
        return res.status(409).json({ message: 'Shift with this name already exists' });
      }
    }

    const updates = {};
    if (name) updates.name = name.trim();
    if (description !== undefined) updates.description = description?.trim();
    if (startTime) updates.startTime = formatTime(startTime);
    if (endTime) updates.endTime = formatTime(endTime);
    if (gracePeriodMinutes !== undefined) updates.gracePeriodMinutes = gracePeriodMinutes;
    if (earlyDepartureMinutes !== undefined) updates.earlyDepartureMinutes = earlyDepartureMinutes;
    if (maxOvertimeMinutes !== undefined) updates.maxOvertimeMinutes = maxOvertimeMinutes;
    if (workingDays !== undefined) updates.workingDays = workingDays;
    if (isNightShift !== undefined) updates.isNightShift = isNightShift;
    if (color) updates.color = color;
    if (isActive !== undefined) updates.isActive = isActive;

    const updatedShift = await Shift.findByIdAndUpdate(req.params.id, updates, { new: true, runValidators: true })
      .populate('createdBy', 'firstName lastName');

    res.json({ message: 'Shift updated successfully', shift: updatedShift });
  } catch (err) {
    console.error('updateShift error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Delete shift (soft delete by setting isActive to false)
const deleteShift = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid shift ID' });
    }

    const shift = await Shift.findById(req.params.id);
    if (!shift) return res.status(404).json({ message: 'Shift not found' });

    // Check if shift has active assignments
    const activeAssignments = await ShiftAssignment.countDocuments({ shift: shift._id, isActive: true });
    if (activeAssignments > 0) {
      return res.status(400).json({ message: 'Cannot delete shift with active assignments. Deactivate assignments first.' });
    }

    shift.isActive = false;
    await shift.save();

    res.json({ message: 'Shift deactivated successfully' });
  } catch (err) {
    console.error('deleteShift error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Assign shift to employee(s)
const assignShift = async (req, res) => {
  try {
    const { shiftId, employeeIds, effectiveFrom, effectiveTo } = req.body;

    if (!shiftId || !mongoose.Types.ObjectId.isValid(shiftId)) {
      return res.status(400).json({ message: 'Valid shift ID is required' });
    }

    if (!employeeIds || !Array.isArray(employeeIds) || employeeIds.length === 0) {
      return res.status(400).json({ message: 'At least one employee ID is required' });
    }

    if (!effectiveFrom) {
      return res.status(400).json({ message: 'Effective from date is required' });
    }

    const shift = await Shift.findById(shiftId);
    if (!shift) return res.status(404).json({ message: 'Shift not found' });

    // Validate employee IDs
    const validEmployeeIds = employeeIds.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validEmployeeIds.length !== employeeIds.length) {
      return res.status(400).json({ message: 'One or more invalid employee IDs' });
    }

    // Check if employees exist
    const employees = await User.find({ _id: { $in: validEmployeeIds }, status: 'Active' });
    if (employees.length !== validEmployeeIds.length) {
      return res.status(400).json({ message: 'One or more employees not found or inactive' });
    }

    const effectiveFromDate = new Date(effectiveFrom);
    const effectiveToDate = effectiveTo ? new Date(effectiveTo) : null;

    // Deactivate existing assignments for these employees that overlap
    await ShiftAssignment.updateMany(
      {
        employee: { $in: validEmployeeIds },
        isActive: true,
        $or: [
          { effectiveTo: { $gte: effectiveFromDate } },
          { effectiveTo: null },
        ],
      },
      { isActive: false }
    );

    // Create new assignments
    const assignments = validEmployeeIds.map(employeeId => ({
      employee: employeeId,
      shift: shiftId,
      effectiveFrom: effectiveFromDate,
      effectiveTo: effectiveToDate,
      assignedBy: req.user._id,
      isActive: true,
    }));

    const created = await ShiftAssignment.insertMany(assignments);

    // Notify employees
    const io = req.app.get('io');
    for (const assignment of created) {
      const employee = employees.find(e => e._id.toString() === assignment.employee.toString());
      if (employee && io) {
        io.to(employee._id.toString()).emit('shift-assigned', {
          shift: { name: shift.name, startTime: shift.startTime, endTime: shift.endTime },
          effectiveFrom: assignment.effectiveFrom,
          effectiveTo: assignment.effectiveTo,
        });
      }
    }

    // Notify admins/managers
    const adminIds = await getUserIdsByRoles(['Admin', 'SuperAdmin', 'HR']);
    const managerIds = [];
    for (const empId of validEmployeeIds) {
      const mgrIds = await getManagerIdsForEmployee(empId);
      managerIds.push(...mgrIds);
    }
    const recipients = [...new Set([...adminIds, ...managerIds])];

    if (recipients.length) {
      await notifyUsers({
        recipients,
        exclude: req.user._id,
        type: 'shift_assigned',
        title: 'Shift Assigned',
        message: `${shift.name} shift assigned to ${employees.length} employee(s) effective ${effectiveFromDate.toDateString()}.`,
        data: {
          action: 'assigned',
          shiftId,
          shiftName: shift.name,
          employeeIds: validEmployeeIds,
          effectiveFrom: effectiveFromDate,
          effectiveTo: effectiveToDate,
          link: '/shifts',
        },
        actor: req.user,
        entityType: 'ShiftAssignment',
        io,
      });
    }

    res.status(201).json({ message: 'Shift assigned successfully', assignments: created });
  } catch (err) {
    console.error('assignShift error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Get shift assignments
const getShiftAssignments = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    let query = {};

    // Employees see only their own assignments
    if (req.user.role === 'Employee') {
      query.employee = req.user._id;
    } else if (req.query.employeeId && mongoose.Types.ObjectId.isValid(req.query.employeeId)) {
      query.employee = req.query.employeeId;
    }

    if (req.query.shiftId && mongoose.Types.ObjectId.isValid(req.query.shiftId)) {
      query.shift = req.query.shiftId;
    }

    if (req.query.isActive !== undefined) {
      query.isActive = req.query.isActive === 'true';
    }

    if (req.query.current === 'true') {
      const now = new Date();
      query.$and = [
        { effectiveFrom: { $lte: now } },
        { $or: [{ effectiveTo: { $gte: now } }, { effectiveTo: null }] },
        { isActive: true },
      ];
    }

    const [total, assignments] = await Promise.all([
      ShiftAssignment.countDocuments(query),
      ShiftAssignment.find(query)
        .populate('employee', 'firstName lastName email photo employeeCode')
        .populate('shift', 'name startTime endTime color')
        .populate('assignedBy', 'firstName lastName')
        .sort({ effectiveFrom: -1 })
        .skip(skip)
        .limit(limit),
    ]);

    res.json({
      assignments,
      pagination: {
        currentPage: page,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        totalItems: total,
        itemsPerPage: limit,
      },
    });
  } catch (err) {
    console.error('getShiftAssignments error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Deactivate shift assignment
const deactivateShiftAssignment = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid assignment ID' });
    }

    const assignment = await ShiftAssignment.findById(req.params.id);
    if (!assignment) return res.status(404).json({ message: 'Assignment not found' });

    // Check authorization
    if (req.user.role === 'Manager') {
      const Team = require('../models/Team');
      const ownsRequest = await Team.exists({
        manager: req.user._id,
        status: 'Active',
        teamMembers: assignment.employee,
      });
      if (!ownsRequest) {
        return res.status(403).json({ message: 'Forbidden: this employee is not in your team' });
      }
    } else if (!['Admin', 'SuperAdmin', 'HR'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    assignment.isActive = false;
    await assignment.save();

    res.json({ message: 'Shift assignment deactivated successfully' });
  } catch (err) {
    console.error('deactivateShiftAssignment error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Get employee's current shift
const getMyCurrentShift = async (req, res) => {
  try {
    const now = new Date();
    const assignment = await ShiftAssignment.findOne({
      employee: req.user._id,
      isActive: true,
      effectiveFrom: { $lte: now },
      $or: [{ effectiveTo: { $gte: now } }, { effectiveTo: null }],
    }).populate('shift', 'name startTime endTime gracePeriodMinutes earlyDepartureMinutes maxOvertimeMinutes isNightShift color workingDays');

    if (!assignment) {
      return res.json({ shift: null });
    }

    res.json({ shift: assignment.shift, effectiveFrom: assignment.effectiveFrom, effectiveTo: assignment.effectiveTo });
  } catch (err) {
    console.error('getMyCurrentShift error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

module.exports = {
  createShift,
  getShifts,
  getShiftById,
  updateShift,
  deleteShift,
  assignShift,
  getShiftAssignments,
  deactivateShiftAssignment,
  getMyCurrentShift,
};