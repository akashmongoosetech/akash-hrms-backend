const mongoose = require('mongoose');

const emailLogSchema = new mongoose.Schema({
  recipientEmail: { type: String, required: true, index: true },
  recipientName: String,
  subject: { type: String, required: true },
  emailType: { type: String, required: true, index: true },
  provider: { type: String, default: 'brevo' },
  messageId: { type: String, index: true },
  relatedEntityId: { type: mongoose.Schema.Types.ObjectId, index: true },
  relatedEntityType: String,
  status: {
    type: String,
    enum: ['QUEUED', 'PROCESSING', 'SENT', 'DELIVERED', 'FAILED', 'BOUNCED', 'RETRYING'],
    default: 'QUEUED',
    index: true
  },
  errorMessage: String,
  retryCount: { type: Number, default: 0 },
  sentAt: Date,
  deliveredAt: Date,
  createdAt: { type: Date, default: Date.now },
});

emailLogSchema.index({ recipientEmail: 1, createdAt: -1 });
emailLogSchema.index({ emailType: 1, status: 1 });
emailLogSchema.index({ relatedEntityType: 1, relatedEntityId: 1 });

module.exports = mongoose.model('EmailLog', emailLogSchema);