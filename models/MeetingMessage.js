const mongoose = require('mongoose');

const meetingMessageSchema = new mongoose.Schema({
  meetingId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Meeting',
    required: true,
    index: true,
  },
  participantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MeetingParticipant',
    required: true,
    index: true,
  },
  senderName: {
    type: String,
    required: true,
    trim: true,
    maxlength: 100,
  },
  senderType: {
    type: String,
    enum: ['host', 'cohost', 'participant', 'guest', 'system'],
    required: true,
  },
  message: {
    type: String,
    required: true,
    maxlength: 5000,
  },
  messageType: {
    type: String,
    enum: ['text', 'system', 'file', 'reaction'],
    default: 'text',
  },
  file: {
    name: String,
    path: String,
    type: String,
    size: Number,
  },
  replyTo: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MeetingMessage',
    default: null,
  },
  reactions: [{
    emoji: { type: String, required: true },
    participantId: { type: mongoose.Schema.Types.ObjectId, ref: 'MeetingParticipant', required: true },
    participantName: { type: String, required: true },
    createdAt: { type: Date, default: Date.now },
  }],
  isDeleted: {
    type: Boolean,
    default: false,
  },
  deletedAt: Date,
  deletedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MeetingParticipant',
  },
}, {
  timestamps: true,
});

meetingMessageSchema.index({ meetingId: 1, createdAt: 1 });
meetingMessageSchema.index({ participantId: 1, createdAt: -1 });
meetingMessageSchema.index({ meetingId: 1, messageType: 1 });

meetingMessageSchema.statics.getChatHistory = async function(meetingId, limit = 100, before = null) {
  const query = { meetingId, isDeleted: false };
  if (before) {
    query.createdAt = { $lt: new Date(before) };
  }
  return this.find(query)
    .sort({ createdAt: -1 })
    .limit(limit)
    .populate('participantId', 'guestName participantType')
    .lean();
};

module.exports = mongoose.model('MeetingMessage', meetingMessageSchema);