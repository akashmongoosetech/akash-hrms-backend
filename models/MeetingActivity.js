const mongoose = require('mongoose');

const meetingActivitySchema = new mongoose.Schema({
  meetingId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Meeting',
    required: true,
    index: true,
  },
  actorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MeetingParticipant',
    required: true,
    index: true,
  },
  actorName: {
    type: String,
    required: true,
  },
  actorType: {
    type: String,
    enum: ['host', 'cohost', 'participant', 'guest', 'system'],
    required: true,
  },
  action: {
    type: String,
    required: true,
    enum: [
      'meeting_created',
      'meeting_started',
      'meeting_ended',
      'meeting_cancelled',
      'meeting_locked',
      'meeting_unlocked',
      'participant_joined',
      'participant_left',
      'participant_admitted',
      'participant_rejected',
      'participant_muted',
      'participant_unmuted',
      'participant_camera_disabled',
      'participant_camera_enabled',
      'participant_removed',
      'participant_screen_share_started',
      'participant_screen_share_stopped',
      'host_transferred',
      'cohost_promoted',
      'cohost_demoted',
      'settings_changed',
      'chat_message_sent',
      'chat_message_deleted',
      'recording_started',
      'recording_stopped',
    ],
  },
  targetParticipantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MeetingParticipant',
    default: null,
    index: true,
  },
  targetName: String,
  metadata: {
    type: mongoose.Schema.Types.Mixed,
    default: {},
  },
  ipAddress: String,
  userAgent: String,
}, {
  timestamps: true,
});

meetingActivitySchema.index({ meetingId: 1, createdAt: -1 });
meetingActivitySchema.index({ actorId: 1, createdAt: -1 });
meetingActivitySchema.index({ action: 1, createdAt: -1 });

meetingActivitySchema.statics.logActivity = async function(data) {
  return this.create(data);
};

meetingActivitySchema.statics.getMeetingActivities = async function(meetingId, limit = 200) {
  return this.find({ meetingId })
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();
};

module.exports = mongoose.model('MeetingActivity', meetingActivitySchema);