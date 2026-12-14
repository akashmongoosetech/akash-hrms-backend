const mongoose = require('mongoose');

const auditLogSchema = new mongoose.Schema({
  // Who performed the action
  actor: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  actorName: { type: String },
  actorRole: { type: String },
  actorIp: { type: String },
  actorUserAgent: { type: String },

  // What action was performed
  action: {
    type: String,
    required: true,
    enum: [
      // User management
      'USER_CREATE', 'USER_UPDATE', 'USER_DELETE', 'USER_ROLE_CHANGE', 'USER_STATUS_CHANGE',
      'USER_PASSWORD_CHANGE', 'USER_PROFILE_UPDATE',
      
      // Attendance
      'ATTENDANCE_PUNCH_IN', 'ATTENDANCE_PUNCH_OUT', 'ATTENDANCE_REGULARIZATION_REQUEST',
      'ATTENDANCE_REGULARIZATION_APPROVE', 'ATTENDANCE_REGULARIZATION_REJECT',
      
      // Leave
      'LEAVE_REQUEST', 'LEAVE_APPROVE', 'LEAVE_REJECT', 'LEAVE_CANCEL', 'LEAVE_BALANCE_ADJUST',
      
      // Shifts
      'SHIFT_CREATE', 'SHIFT_UPDATE', 'SHIFT_DELETE', 'SHIFT_ASSIGN', 'SHIFT_UNASSIGN',
      
      // Payroll
      'PAYROLL_RUN', 'PAYSLIP_GENERATE', 'PAYROLL_APPROVE', 'FULL_FINAL_SETTLEMENT',
      
      // Recruitment
      'CANDIDATE_CREATE', 'CANDIDATE_UPDATE', 'CANDIDATE_HIRE', 'CANDIDATE_REJECT',
      
      // Performance
      'APPRAISAL_CREATE', 'APPRAISAL_UPDATE', 'APPRAISAL_APPROVE',
      
      // Documents
      'DOCUMENT_UPLOAD', 'DOCUMENT_VERIFY', 'DOCUMENT_EXPIRY_ALERT',
      
      // Settings
      'SETTINGS_CHANGE', 'ROLE_PERMISSION_CHANGE', 'ORG_SETTINGS_CHANGE',
      
      // Security
      'LOGIN_SUCCESS', 'LOGIN_FAILED', 'LOGOUT', 'PASSWORD_RESET_REQUEST', 'PASSWORD_RESET',
      'SESSION_EXPIRED', 'CONSENT_GIVEN', 'CONSENT_REVOKED',
      
      // Data
      'DATA_EXPORT', 'DATA_IMPORT', 'BULK_OPERATION',
    ],
  },
  description: { type: String },

  // Target entity
  entityType: { type: String }, // e.g., 'User', 'Leave', 'Attendance', 'Shift'
  entityId: { type: mongoose.Schema.Types.ObjectId },
  entityName: { type: String }, // Human-readable name for the entity

  // Changes made (for updates)
  changes: {
    before: { type: mongoose.Schema.Types.Mixed },
    after: { type: mongoose.Schema.Types.Mixed },
    fields: [{ type: String }], // List of fields that changed
  },

  // Metadata
  metadata: { type: mongoose.Schema.Types.Mixed },
  severity: {
    type: String,
    enum: ['low', 'medium', 'high', 'critical'],
    default: 'medium',
  },
  status: {
    type: String,
    enum: ['success', 'failure', 'pending'],
    default: 'success',
  },
  errorMessage: { type: String },

  // Request context
  requestId: { type: String },
  requestPath: { type: String },
  requestMethod: { type: String },

}, { timestamps: true });

// Indexes for efficient queries
auditLogSchema.index({ actor: 1, createdAt: -1 });
auditLogSchema.index({ entityType: 1, entityId: 1, createdAt: -1 });
auditLogSchema.index({ action: 1, createdAt: -1 });
auditLogSchema.index({ severity: 1, createdAt: -1 });
auditLogSchema.index({ status: 1, createdAt: -1 });
auditLogSchema.index({ requestId: 1 });
auditLogSchema.index({ createdAt: -1 }); // For retention cleanup

// TTL index for automatic cleanup (optional - uncomment and set days)
// auditLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 365 * 24 * 60 * 60 }); // 1 year

module.exports = mongoose.model('AuditLog', auditLogSchema);