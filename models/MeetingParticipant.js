const mongoose = require('mongoose');
const crypto = require('crypto');

const participantSettingsSchema = new mongoose.Schema({
  canSendChat: { type: Boolean, default: true },
  canShareScreen: { type: Boolean, default: true },
  canUnmuteSelf: { type: Boolean, default: false },
  canPublishCamera: { type: Boolean, default: true },
  canInviteOthers: { type: Boolean, default: false },
}, { _id: false });

const meetingParticipantSchema = new mongoose.Schema({
  meetingId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Meeting',
    required: true,
    index: true,
  },
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
    index: true,
  },
  guestName: {
    type: String,
    trim: true,
    maxlength: 100,
  },
  participantType: {
    type: String,
    enum: ['host', 'cohost', 'participant', 'guest'],
    required: true,
    default: 'participant',
    index: true,
  },
  participantTokenHash: {
    type: String,
    select: false,
  },
  joinedAt: {
    type: Date,
  },
  leftAt: {
    type: Date,
  },
  leaveReason: {
    type: String,
    enum: ['leave', 'disconnect', null],
    default: null,
  },
  duration: {
    type: Number,
    default: 0,
  },
  microphoneState: {
    type: Boolean,
    default: false,
  },
  cameraState: {
    type: Boolean,
    default: false,
  },
  screenShareState: {
    type: Boolean,
    default: false,
  },
  raisedHand: {
    type: Boolean,
    default: false,
  },
  connectionState: {
    type: String,
    enum: ['connecting', 'connected', 'disconnected', 'failed', 'reconnecting'],
    default: 'connecting',
  },
  settings: {
    type: participantSettingsSchema,
    default: () => ({}),
  },
  mediaInfo: {
    audioProducerId: String,
    videoProducerId: String,
    screenProducerId: String,
    transportId: String,
  },
  ipAddress: String,
  userAgent: String,
  lastActivityAt: Date,
}, {
  timestamps: true,
});

meetingParticipantSchema.index({ meetingId: 1, participantType: 1 });
meetingParticipantSchema.index({ meetingId: 1, userId: 1 }, { unique: true, partialFilterExpression: { userId: { $ne: null } } });
meetingParticipantSchema.index({ meetingId: 1, guestName: 1 }, { unique: true, partialFilterExpression: { userId: null } });
meetingParticipantSchema.index({ userId: 1, createdAt: -1 });
meetingParticipantSchema.index({ meetingId: 1, joinedAt: 1 });

meetingParticipantSchema.methods.verifyParticipantToken = function(token) {
  if (!token || typeof token !== 'string' || !this.participantTokenHash) return false;
  const stored = Buffer.from(this.participantTokenHash, 'hex');
  const candidate = Buffer.from(crypto.createHash('sha256').update(token).digest('hex'), 'hex');
  if (stored.length !== candidate.length) return false;
  return crypto.timingSafeEqual(stored, candidate);
};

meetingParticipantSchema.statics.generateParticipantToken = function() {
  return crypto.randomBytes(24).toString('hex');
};

meetingParticipantSchema.statics.hashToken = function(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
};

meetingParticipantSchema.virtual('displayName').get(function() {
  if (this.userId) return null;
  return this.guestName;
});

module.exports = mongoose.model('MeetingParticipant', meetingParticipantSchema);