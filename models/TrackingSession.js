const mongoose = require('mongoose');

/**
 * A tracking session.
 *
 * Two independent sources exist:
 *  - `login`     : started when the employee's application session starts
 *                  (after a successful login) and stopped on logout.
 *  - `attendance`: started on punch-in and stopped on punch-out.
 *
 * Both can be active at the same time for one employee; they are closed
 * independently, which is what lets login tracking continue after punch-out.
 */
const trackingSessionSchema = new mongoose.Schema(
  {
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },

    source: {
      type: String,
      enum: ['login', 'attendance'],
      required: true,
    },

    /** Set for attendance sessions: the Attendance document they belong to. */
    attendanceSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Attendance',
      default: null,
    },

    status: {
      type: String,
      enum: ['active', 'stopped'],
      default: 'active',
      index: true,
    },

    startedAt: { type: Date, default: Date.now },
    endedAt: { type: Date, default: null },

    // No `enum` here: Mongoose rejects null values inside an enum list, and
    // an open session legitimately has no stop reason. The controller only
    // ever writes one of the known values below.
    // Known values: 'logout' | 'punch-out' | 'manual' | 'server-logout' | 'replaced'
    stopReason: {
      type: String,
      default: null,
      maxlength: 32,
    },

    /** Last time a location fix was accepted for this session. */
    lastLocationAt: { type: Date, default: null },

    deviceInfo: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

// "Is this employee currently tracked under source X?" — served by this index.
trackingSessionSchema.index({ employeeId: 1, source: 1, status: 1 });
// Staleness sweep + "currently tracked" statistics.
trackingSessionSchema.index({ status: 1, lastLocationAt: -1 });

/** Return the open session for a source, creating one when missing. */
trackingSessionSchema.statics.ensureActive = async function (employeeId, source, extra = {}) {
  const existing = await this.findOne({ employeeId, source, status: 'active' }).sort({
    startedAt: -1,
  });
  if (existing) return existing;
  return this.create({ employeeId, source, ...extra });
};

/** Close the open session for a source. Idempotent — returns null when nothing was open. */
trackingSessionSchema.statics.stopActive = async function (employeeId, source, reason) {
  return this.findOneAndUpdate(
    { employeeId, source, status: 'active' },
    { $set: { status: 'stopped', endedAt: new Date(), stopReason: reason || null } },
    { new: true }
  );
};

/** True when the employee has at least one open session of any source. */
trackingSessionSchema.statics.hasActiveSession = async function (employeeId) {
  const count = await this.countDocuments({ employeeId, status: 'active' });
  return count > 0;
};

module.exports = mongoose.model('TrackingSession', trackingSessionSchema);
