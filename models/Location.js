const mongoose = require('mongoose');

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
  trackingStatus: {
    type: String,
    enum: ['Active', 'Inactive', 'Offline', 'PermissionDenied', 'LocationUnavailable', 'Stale'],
    default: 'Active',
    index: true
  },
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

// Static method to update latest location for an employee
locationSchema.statics.updateLatestLocation = async function(employeeId, locationData) {
  // Remove previous latest flag
  await this.updateMany(
    { employeeId, isLatest: true },
    { isLatest: false }
  );
  
  // Create new location
  const location = await this.create({
    ...locationData,
    employeeId,
    isLatest: true,
    timestamp: locationData.timestamp || new Date(),
    trackingStatus: locationData.trackingStatus || 'Active'
  });
  
  return location;
};

// Static method to stop tracking for an employee
locationSchema.statics.stopTracking = async function(employeeId) {
  await this.updateMany(
    { employeeId, isLatest: true },
    { isLatest: false, trackingStatus: 'Inactive' }
  );
  
  return this.create({
    employeeId,
    latitude: null,
    longitude: null,
    accuracy: 0,
    timestamp: new Date(),
    trackingStatus: 'Inactive',
    isLatest: true
  });
};

module.exports = mongoose.model('Location', locationSchema);
