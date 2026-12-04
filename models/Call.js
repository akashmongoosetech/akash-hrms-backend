const mongoose = require('mongoose');

const callSchema = new mongoose.Schema({
  callerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  receiverId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  callType: { type: String, enum: ['voice', 'video'], required: true, index: true },
  callStatus: {
    type: String,
    enum: [
      'calling',
      'ringing',
      'connected',
      'rejected',
      'cancelled',
      'busy',
      'missed',
      'ended',
      'failed',
    ],
    required: true,
    index: true,
  },
  startedAt: { type: Date },
  answeredAt: { type: Date },
  endedAt: { type: Date },
  duration: { type: Number }, // seconds
  missedAt: { type: Date },
  rejectedAt: { type: Date },
}, { timestamps: true });

// Efficient lookup of a user's call history (incoming + outgoing), newest first.
callSchema.index({ callerId: 1, createdAt: -1 });
callSchema.index({ receiverId: 1, createdAt: -1 });
callSchema.index({ callStatus: 1, createdAt: -1 });

module.exports = mongoose.model('Call', callSchema);
