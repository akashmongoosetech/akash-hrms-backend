const mongoose = require('mongoose');
const crypto = require('crypto');

const meetingSettingsSchema = new mongoose.Schema({
  allowGuests: { type: Boolean, default: true },
  waitingRoom: { type: Boolean, default: true },
  allowChat: { type: Boolean, default: true },
  allowScreenShare: { type: Boolean, default: true },
  allowSelfUnmute: { type: Boolean, default: false },
  allowCameraPublish: { type: Boolean, default: true },
  lockMeeting: { type: Boolean, default: false },
  joinBeforeHost: { type: Boolean, default: true },
  muteOnEntry: { type: Boolean, default: true },
  videoOnEntry: { type: Boolean, default: false },
  recordingEnabled: { type: Boolean, default: false },
  maxParticipants: { type: Number, default: 100 },
}, { _id: false });

const meetingSchema = new mongoose.Schema({
  meetingId: {
    type: String,
    required: true,
    unique: true,
    index: true,
    uppercase: true,
  },
  accessTokenHash: {
    type: String,
    required: true,
    select: false,
  },
  meetingPasswordHash: {
    type: String,
    select: false,
  },
  title: {
    type: String,
    required: true,
    trim: true,
    maxlength: 200,
  },
  description: {
    type: String,
    trim: true,
    maxlength: 2000,
  },
  hostId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true,
  },
  coHosts: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  }],
  invitedUsers: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  }],
  meetingType: {
    type: String,
    enum: ['instant', 'scheduled', 'personal'],
    required: true,
    default: 'instant',
  },
  scheduledAt: {
    type: Date,
    index: true,
  },
  startedAt: {
    type: Date,
  },
  endedAt: {
    type: Date,
  },
  duration: {
    type: Number,
    default: 0,
  },
  status: {
    type: String,
    enum: ['scheduled', 'waiting', 'live', 'ended', 'cancelled', 'expired'],
    default: 'scheduled',
    index: true,
  },
  settings: {
    type: meetingSettingsSchema,
    default: () => ({}),
  },
  timeZone: {
    type: String,
    default: 'UTC',
  },
  personalMeetingId: {
    type: String,
    sparse: true,
    index: true,
  },
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true },
});

meetingSchema.index({ hostId: 1, createdAt: -1 });
meetingSchema.index({ status: 1, scheduledAt: 1 });
meetingSchema.index({ 'coHosts': 1 });

meetingSchema.virtual('joinUrl').get(function() {
  const base = process.env.FRONTEND_URL || 'http://localhost:5173';
  return `${base}/meeting/join/${this.meetingId}`;
});

meetingSchema.methods.verifyAccessToken = function(token) {
  if (!token || typeof token !== 'string' || !this.accessTokenHash) return false;
  const stored = Buffer.from(this.accessTokenHash, 'hex');
  const candidate = Buffer.from(crypto.createHash('sha256').update(token).digest('hex'), 'hex');
  if (stored.length !== candidate.length) return false;
  return crypto.timingSafeEqual(stored, candidate);
};

meetingSchema.statics.generateMeetingId = function() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let result = '';
  for (let i = 0; i < 12; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
    if (i === 3 || i === 7) result += '-';
  }
  return result;
};

meetingSchema.statics.generateAccessToken = function() {
  return crypto.randomBytes(32).toString('hex');
};

meetingSchema.statics.hashToken = function(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
};

module.exports = mongoose.model('Meeting', meetingSchema);