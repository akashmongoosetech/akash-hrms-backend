const AuditLog = require('../models/AuditLog');
const User = require('../models/User');

/**
 * Log an audit event.
 * 
 * @param {Object} params
 * @param {string} params.actorId - ID of the user performing the action
 * @param {string} params.action - Action type (from AuditLog schema enum)
 * @param {string} [params.description] - Human-readable description
 * @param {string} [params.entityType] - Type of entity affected
 * @param {mongoose.Types.ObjectId|string} [params.entityId] - ID of affected entity
 * @param {string} [params.entityName] - Human-readable name of entity
 * @param {Object} [params.changes] - { before, after, fields }
 * @param {Object} [params.metadata] - Additional context
 * @param {string} [params.severity] - low, medium, high, critical
 * @param {string} [params.status] - success, failure, pending
 * @param {string} [params.errorMessage] - Error message if failed
 * @param {Object} [params.request] - Express request object for context
 * @returns {Promise<AuditLog>} Created audit log entry
 */
const logAudit = async ({
  actorId,
  action,
  description,
  entityType,
  entityId,
  entityName,
  changes,
  metadata,
  severity = 'medium',
  status = 'success',
  errorMessage,
  request,
} = {}) => {
  try {
    let actorName = '';
    let actorRole = '';
    let actorIp = '';
    let actorUserAgent = '';
    let requestId = '';
    let requestPath = '';
    let requestMethod = '';

    if (request) {
      requestId = request.id || request.headers['x-request-id'] || '';
      requestPath = request.originalUrl || request.url || '';
      requestMethod = request.method || '';
      actorIp = request.ip || request.headers['x-forwarded-for'] || '';
      actorUserAgent = request.get('User-Agent') || '';
    }

    // Fetch actor details if not provided
    if (actorId) {
      const actor = await User.findById(actorId).select('firstName lastName role').lean();
      if (actor) {
        actorName = `${actor.firstName || ''} ${actor.lastName || ''}`.trim();
        actorRole = actor.role;
      }
    }

    const auditLog = new AuditLog({
      actor: actorId,
      actorName,
      actorRole,
      actorIp,
      actorUserAgent,
      action,
      description,
      entityType,
      entityId: entityId ? new mongoose.Types.ObjectId(entityId) : undefined,
      entityName,
      changes,
      metadata,
      severity,
      status,
      errorMessage,
      requestId,
      requestPath,
      requestMethod,
    });

    await auditLog.save();
    return auditLog;
  } catch (err) {
    // Never let audit logging failures break the main operation
    console.error('Audit log failed:', err.message);
    return null;
  }
};

/**
 * Middleware to automatically log audit events for certain routes.
 * Attaches a `logAudit` function to `res.locals`.
 */
const auditMiddleware = (options = {}) => {
  const { 
    actions = {}, // Map of route patterns to action types
    severity = 'medium',
    excludePaths = ['/api/health', '/api/uploads'],
  } = options;

  return (req, res, next) => {
    // Skip excluded paths
    if (excludePaths.some(path => req.path.startsWith(path))) {
      return next();
    }

    // Attach audit logger to response locals
    res.locals.logAudit = async (action, details = {}) => {
      return logAudit({
        actorId: req.user?._id,
        action,
        request: req,
        severity,
        ...details,
      });
    };

    // Auto-log on response finish for configured actions
    const originalSend = res.send;
    res.send = function (body) {
      const routeAction = actions[req.route?.path] || actions[req.path];
      if (routeAction && res.statusCode >= 200 && res.statusCode < 400) {
        logAudit({
          actorId: req.user?._id,
          action: routeAction,
          request: req,
          severity,
          status: 'success',
          metadata: {
            statusCode: res.statusCode,
            params: req.params,
            query: req.query,
            // Don't log sensitive body data
          },
        }).catch(() => {}); // Fire and forget
      }
      return originalSend.call(this, body);
    };

    next();
  };
};

/**
 * Pre-defined action mappings for common routes.
 */
const AUDIT_ACTIONS = {
  // User management
  'POST /api/users': 'USER_CREATE',
  'PUT /api/users/:id': 'USER_UPDATE',
  'DELETE /api/users/:id': 'USER_DELETE',
  'PUT /api/users/:id (role)': 'USER_ROLE_CHANGE',
  'PUT /api/users/:id (status)': 'USER_STATUS_CHANGE',

  // Attendance
  'POST /api/attendance/punch-in': 'ATTENDANCE_PUNCH_IN',
  'POST /api/attendance/punch-out': 'ATTENDANCE_PUNCH_OUT',
  'POST /api/attendance-regularization': 'ATTENDANCE_REGULARIZATION_REQUEST',
  'PUT /api/attendance-regularization/:id/status (Approved)': 'ATTENDANCE_REGULARIZATION_APPROVE',
  'PUT /api/attendance-regularization/:id/status (Rejected)': 'ATTENDANCE_REGULARIZATION_REJECT',

  // Leave
  'POST /api/leaves': 'LEAVE_REQUEST',
  'PUT /api/leaves/:id/status (Approved)': 'LEAVE_APPROVE',
  'PUT /api/leaves/:id/status (Rejected)': 'LEAVE_REJECT',
  'DELETE /api/leaves/:id': 'LEAVE_CANCEL',

  // Shifts
  'POST /api/shifts': 'SHIFT_CREATE',
  'PUT /api/shifts/:id': 'SHIFT_UPDATE',
  'DELETE /api/shifts/:id': 'SHIFT_DELETE',
  'POST /api/shifts/assign': 'SHIFT_ASSIGN',
  'DELETE /api/shifts/assignments/:id': 'SHIFT_UNASSIGN',

  // Security
  'POST /api/auth/login': 'LOGIN_SUCCESS',
  'POST /api/auth/login (failed)': 'LOGIN_FAILED',
  'POST /api/auth/forgot-password': 'PASSWORD_RESET_REQUEST',
  'POST /api/auth/reset-password': 'PASSWORD_RESET',

  // Consent
  'POST /api/location/consent/give': 'CONSENT_GIVEN',
  'POST /api/location/consent/revoke': 'CONSENT_REVOKED',
};

/**
 * Get action type from request.
 */
const getAuditAction = (req, res) => {
  const key = `${req.method} ${req.route?.path || req.path}`;
  return AUDIT_ACTIONS[key] || null;
};

module.exports = {
  logAudit,
  auditMiddleware,
  getAuditAction,
  AUDIT_ACTIONS,
};