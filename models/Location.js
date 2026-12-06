const mongoose = require('mongoose');

/**
 * Location history (append-only) for the employee tracking system.
 *
 * One document is written per *sampled* fix (see LOCATION_HISTORY_* settings
 * in .env.example). The "latest" location lives in `EmployeeLocation`, so this
 * collection only ever grows — a TTL index on `expiresAt` applies the
 * configured retention policy.
 *
 * The collection intentionally keeps its original name (`locations`) so all
 * history recorded before this upgrade remains queryable.
 */
const locationSchema = new mongoose.Schema({
  employeeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  latitude: {
    type: Number,
    required: true,
    min: -90,
    max: 90
  },
  longitude: {
    type: Number,
    required: true,
    min: -180,
    max: 180
  },
  accuracy: {
    type: Number,
    default: 0
  },
  altitude: {
    type: Number,
    default: null
  },
  heading: {
    type: Number,
    default: null
  },
  speed: {
    type: Number,
    default: null
  },
  deviceInfo: {
    type: mongoose.Schema.Types.Mixed,
    default: {}
  },
  address: {
    type: String,
    default: ''
  },
  timestamp: {
    type: Date,
    default: Date.now,
    index: true
  },

  /** Which tracking condition produced this fix. */
  trackingSource: {
    type: String,
    enum: ['login', 'attendance'],
    default: 'login'
  },

  /** Attendance session the fix belongs to (attendance-sourced fixes only). */
  attendanceSessionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Attendance',
    default: null
  },

  /** Tracking session active when the fix arrived. */
  sessionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'TrackingSession',
    default: null
  },

  trackingStatus: {
    type: String,
    enum: ['Active', 'Inactive', 'Offline', 'PermissionDenied', 'LocationUnavailable', 'Stale'],
    default: 'Active',
    index: true
  },

  /**
   * Retention deadline. Set on write as `timestamp + LOCATION_HISTORY_RETENTION_DAYS`.
   * The TTL index below deletes the document once this date passes. Keeping it
   * as a separate field (instead of making `timestamp` itself a TTL index)
   * avoids an options conflict with the pre-existing `timestamp_1` index on
   * already-deployed databases.
   */
  expiresAt: {
    type: Date,
    default: null
  },

  // Kept for backwards compatibility with pre-existing readers: only the most
  // recent document for an employee carries `isLatest: true`, and only until
  // the next fix arrives. New code reads `EmployeeLocation` instead.
  isLatest: {
    type: Boolean,
    default: false
  }
}, {
  timestamps: true
});

// Index for efficient queries
locationSchema.index({ employeeId: 1, timestamp: -1 });
locationSchema.index({ employeeId: 1, isLatest: -1 });
locationSchema.index({ trackingStatus: 1, timestamp: -1 });

// Retention: delete historical fixes once `expiresAt` passes (90 days by default).
locationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/** Compute the retention deadline for a fix. */
const retentionDays = () => {
  const raw = Number(process.env.LOCATION_HISTORY_RETENTION_DAYS);
  return Number.isFinite(raw) && raw > 0 ? raw : 90;
};

locationSchema.statics.retentionDeadline = function (fixDate) {
  const base = fixDate instanceof Date ? fixDate : new Date(fixDate);
  return new Date(base.getTime() + retentionDays() * 24 * 60 * 60 * 1000);
};

/**
 * Append a history point. Kept as a thin wrapper so callers never have to
 * remember the retention field.
 */
locationSchema.statics.appendHistory = async function (employeeId, locationData) {
  const timestamp = locationData.timestamp || new Date();
  return this.create({
    employeeId,
    isLatest: false,
    ...locationData,
    timestamp,
    expiresAt: this.retentionDeadline(timestamp)
  });
};

/**
 * Append many history points in one round trip (offline-queue / batch flush).
 */
locationSchema.statics.appendHistoryBulk = async function (docs) {
  if (!docs || docs.length === 0) return null;
  const operations = docs.map((doc) => ({
    insertOne: {
      document: {
        ...doc,
        expiresAt: this.retentionDeadline(doc.timestamp || new Date()),
        isLatest: false
      }
    }
  }));
  return this.bulkWrite(operations, { ordered: false });
};

// Static method to update latest location for an employee
//
// Still used by the punch-in / punch-out paths so their coordinates land in
// history with the right retention deadline. The "latest" flag is maintained
// for legacy readers only; new readers use the EmployeeLocation collection.
locationSchema.statics.updateLatestLocation = async function(employeeId, locationData) {
  // Remove previous latest flag
  await this.updateMany(
    { employeeId, isLatest: true },
    { isLatest: false }
  );

  // Create new location
  const location = await this.appendHistory(employeeId, {
    ...locationData,
    isLatest: true,
    trackingStatus: locationData.trackingStatus || 'Active'
  });

  return location;
};

// Static method to stop tracking for an employee
//
// Historical versions inserted a placeholder document with `latitude: null`,
// which the schema rejects (min/max + required), so stopping tracking always
// failed with a validation error. Marking the existing latest document as
// Inactive is both correct and non-destructive: the real coordinates stay
// available for history.
locationSchema.statics.stopTracking = async function(employeeId) {
  const marked = await this.updateMany(
    { employeeId, isLatest: true },
    { isLatest: false, trackingStatus: 'Inactive' }
  );

  // No location has ever been recorded: there is nothing to mark.
  if (!marked.matchedCount && !marked.modifiedCount) return null;

  return this.findOne({ employeeId }).sort({ timestamp: -1 });
};

module.exports = mongoose.model('Location', locationSchema);
