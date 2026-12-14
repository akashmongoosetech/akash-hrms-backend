const mongoose = require('mongoose');

const shiftSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  description: { type: String, maxlength: 500 },
  startTime: { type: String, required: true }, // HH:MM format (24-hour)
  endTime: { type: String, required: true }, // HH:MM format (24-hour)
  gracePeriodMinutes: { type: Number, default: 15 }, // Late arrival grace period
  earlyDepartureMinutes: { type: Number, default: 10 }, // Early departure grace period
  maxOvertimeMinutes: { type: Number, default: 120 }, // Max overtime per day
  workingDays: [{ type: Number, min: 0, max: 6 }], // 0=Sunday, 6=Saturday
  isNightShift: { type: Boolean, default: false },
  color: { type: String, default: '#3B82F6' }, // For UI display
  isActive: { type: Boolean, default: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

const shiftAssignmentSchema = new mongoose.Schema({
  employee: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  shift: { type: mongoose.Schema.Types.ObjectId, ref: 'Shift', required: true },
  effectiveFrom: { type: Date, required: true },
  effectiveTo: { type: Date }, // Optional end date
  assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  isActive: { type: Boolean, default: true },
}, { timestamps: true });

// Indexes
shiftSchema.index({ name: 1 });
shiftSchema.index({ isActive: 1 });
shiftAssignmentSchema.index({ employee: 1, effectiveFrom: 1 });
shiftAssignmentSchema.index({ employee: 1, isActive: 1 });
shiftAssignmentSchema.index({ shift: 1 });

module.exports = {
  Shift: mongoose.model('Shift', shiftSchema),
  ShiftAssignment: mongoose.model('ShiftAssignment', shiftAssignmentSchema),
};