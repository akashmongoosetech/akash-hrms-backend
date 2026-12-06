const mongoose = require('mongoose');

/**
 * Latest known location for one employee — exactly one document per employee
 * (`employeeId` is unique).
 *
 * The `Location` collection keeps the full history; this collection exists so
 * the live map / employee list never has to sort and group the whole history
 * on every request.
 */
const employeeLocationSchema = new mongoose.Schema(
  {
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      unique: true,
    },

    latitude: { type: Number, required: true, min: -90, max: 90 },
    longitude: { type: Number, required: true, min: -180, max: 180 },
    accuracy: { type: Number, default: 0, min: 0 },
    altitude: { type: Number, default: null },
    heading: { type: Number, default: null },
    speed: { type: Number, default: null },

    /** Device-reported fix time. Ordering is always decided by this value. */
    timestamp: { type: Date, required: true },

    address: { type: String, default: '' },
    deviceInfo: { type: mongoose.Schema.Types.Mixed, default: {} },

    /** Which tracking condition produced this fix. */
    trackingSource: {
      type: String,
      enum: ['login', 'attendance'],
      default: 'login',
    },

    /** Attendance session the fix belongs to (only for attendance fixes). */
    attendanceSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Attendance',
      default: null,
    },

    /** Tracking session (login or attendance) active when the fix arrived. */
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TrackingSession',
      default: null,
    },

    trackingStatus: {
      type: String,
      enum: ['Active', 'Inactive', 'Offline', 'PermissionDenied', 'LocationUnavailable', 'Stale'],
      default: 'Active',
    },
  },
  { timestamps: true }
);

// Live-map reads: one document per employee, ordered by freshness.
employeeLocationSchema.index({ timestamp: -1 });
employeeLocationSchema.index({ trackingStatus: 1, timestamp: -1 });

/**
 * Upsert the latest fix, but only when it is actually newer than what is
 * stored. Returns the stored document.
 *
 * The timestamp comparison is what stops a queued/offline update (or a
 * reordered request) from overwriting a newer location.
 */
employeeLocationSchema.statics.upsertIfNewer = async function (employeeId, data) {
  const timestamp = data.timestamp instanceof Date ? data.timestamp : new Date(data.timestamp);

  // Clear the previous latest flag atomically, but only when the incoming fix
  // wins the timestamp comparison.
  const updated = await this.findOneAndUpdate(
    {
      employeeId,
      $or: [{ timestamp: { $lt: timestamp } }, { timestamp: { $exists: false } }],
    },
    {
      $set: {
        latitude: data.latitude,
        longitude: data.longitude,
        accuracy: data.accuracy,
        altitude: data.altitude ?? null,
        heading: data.heading ?? null,
        speed: data.speed ?? null,
        timestamp,
        address: data.address || '',
        deviceInfo: data.deviceInfo || {},
        trackingSource: data.trackingSource || 'login',
        attendanceSessionId: data.attendanceSessionId || null,
        sessionId: data.sessionId || null,
        trackingStatus: data.trackingStatus || 'Active',
      },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  ).catch((err) => {
    // Two concurrent updates can race on the unique index; the loser retries
    // once as a plain read so the caller still gets the stored document.
    if (err && err.code === 11000) return this.findOne({ employeeId });
    throw err;
  });

  if (updated && updated.timestamp > timestamp) {
    // A newer fix landed between our read and write — keep it.
    return this.findOne({ employeeId });
  }
  return updated;
};

module.exports = mongoose.model('EmployeeLocation', employeeLocationSchema);
