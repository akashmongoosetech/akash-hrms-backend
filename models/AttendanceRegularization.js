const mongoose = require('mongoose');

const attendanceRegularizationSchema = new mongoose.Schema({
  employee: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  date: { type: Date, required: true }, // The date for which regularization is requested
  type: { type: String, enum: ['missed_punch_in', 'missed_punch_out', 'wrong_time', 'location_correction'], required: true },
  requestedPunchIn: { type: Date },
  requestedPunchOut: { type: Date },
  requestedLocation: {
    latitude: { type: Number, min: -90, max: 90 },
    longitude: { type: Number, min: -180, max: 180 },
    address: { type: String, maxlength: 500 },
  },
  reason: { type: String, required: true, maxlength: 1000 },
  supportingDocument: { type: String }, // File path for supporting document
  status: { type: String, enum: ['Pending', 'Approved', 'Rejected'], default: 'Pending' },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  reviewedAt: { type: Date },
  reviewComments: { type: String, maxlength: 1000 },
  originalAttendance: { type: mongoose.Schema.Types.ObjectId, ref: 'Attendance' }, // Reference to original attendance record if exists
}, { timestamps: true });

// Index for efficient queries
attendanceRegularizationSchema.index({ employee: 1, date: 1 });
attendanceRegularizationSchema.index({ status: 1 });
attendanceRegularizationSchema.index({ employee: 1, status: 1 });

module.exports = mongoose.model('AttendanceRegularization', attendanceRegularizationSchema);