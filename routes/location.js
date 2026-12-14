const express = require('express');
const router = express.Router();
const {
  updateLocation,
  stopTracking,
  getLiveLocations,
  getLocationHistory,
  getCurrentLocation,
  getMyLocation,
  getLocationStatus,
  getEmployeesForTracking,
  giveLocationConsent,
  revokeLocationConsent,
  getLocationConsent,
} = require('../controllers/locationController');
const {
  startSession,
  stopSession,
  reportPermission,
  getMyTrackingStatus,
  getStats
} = require('../controllers/trackingController');
const authenticate = require('../middleware/auth');
const authorizeRoles = require('../middleware/authorize');
const rateLimit = require('../middleware/rateLimit');

// ---------------------------------------------------------------------------
// Employee routes - require authentication
// ---------------------------------------------------------------------------

// Live location ingestion. Rate limited per user: a normal client sends one
// fix every 10-15s (plus an offline-queue flush), so 60/minute leaves plenty
// of headroom while still stopping abuse. Tunable via env.
router.post(
  '/update',
  authenticate,
  rateLimit({
    name: 'location-update',
    max: Number(process.env.LOCATION_UPDATE_RATE_LIMIT_PER_MIN) || 60,
    windowMs: 60 * 1000,
  }),
  updateLocation
);

router.post('/stop', authenticate, stopTracking);
router.get('/my-location', authenticate, getMyLocation);

// Consent management
router.post('/consent/give', authenticate, giveLocationConsent);
router.post('/consent/revoke', authenticate, revokeLocationConsent);
router.get('/consent', authenticate, getLocationConsent);

// Tracking lifecycle: login / attendance sessions (Phase 2 conditions).
router.post(
  '/session/start',
  authenticate,
  rateLimit({ name: 'tracking-session', max: 30, windowMs: 60 * 1000 }),
  startSession
);
router.post('/session/stop', authenticate, stopSession);

// Device permission state (never a coordinate) + the employee's own status.
router.post('/permission', authenticate, reportPermission);
router.get('/tracking-status', authenticate, getMyTrackingStatus);

// Admin routes - require authentication and admin or superadmin role
router.get('/live', authenticate, authorizeRoles(['Admin', 'SuperAdmin']), getLiveLocations);
router.get('/stats', authenticate, authorizeRoles(['Admin', 'SuperAdmin']), getStats);
router.get('/history/:employeeId', authenticate, authorizeRoles(['Admin', 'SuperAdmin']), getLocationHistory);
router.get('/current/:employeeId', authenticate, authorizeRoles(['Admin', 'SuperAdmin']), getCurrentLocation);
router.get('/status/:employeeId', authenticate, authorizeRoles(['Admin', 'SuperAdmin']), getLocationStatus);

// Employee list for tracking dropdown - Admin and SuperAdmin
router.get('/employees', authenticate, authorizeRoles(['Admin', 'SuperAdmin']), getEmployeesForTracking);

module.exports = router;
