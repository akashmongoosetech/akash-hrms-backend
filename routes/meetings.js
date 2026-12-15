const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();

const joinLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many join requests. Please try again shortly.' },
});
const meetingController = require('../controllers/meetingController');
const authenticate = require('../middleware/auth');
const optionalAuth = require('../middleware/optionalAuth');
const authorizeRoles = require('../middleware/authorize');

const ALL_ROLES = ['Employee', 'Admin', 'SuperAdmin', 'HR', 'Manager'];

// Public meeting summary for the join page (guests included). Registered
// before '/:meetingId' so it is not captured as an id.
router.get('/code/:meetingId', optionalAuth, meetingController.getPublicMeeting);

router.post('/', authenticate, authorizeRoles(ALL_ROLES), meetingController.createMeeting);
router.get('/', authenticate, authorizeRoles(ALL_ROLES), meetingController.getMeetings);
router.get('/history', authenticate, authorizeRoles(ALL_ROLES), meetingController.getMeetingHistory);
router.get('/ice-servers', authenticate, authorizeRoles(ALL_ROLES), meetingController.getIceServers);
router.get('/:meetingId', authenticate, authorizeRoles(ALL_ROLES), meetingController.getMeetingById);
router.put('/:meetingId', authenticate, authorizeRoles(ALL_ROLES), meetingController.updateMeeting);
router.delete('/:meetingId', authenticate, authorizeRoles(ALL_ROLES), meetingController.deleteMeeting);

router.post('/:meetingId/join', joinLimiter, optionalAuth, meetingController.joinMeeting);
router.get('/:meetingId/participant-status', optionalAuth, meetingController.getParticipantStatus);
router.post('/:meetingId/leave', optionalAuth, meetingController.leaveMeeting);
router.post('/:meetingId/start', authenticate, authorizeRoles(ALL_ROLES), meetingController.startMeeting);
router.post('/:meetingId/end', authenticate, authorizeRoles(ALL_ROLES), meetingController.endMeeting);

router.post('/:meetingId/admit', authenticate, authorizeRoles(ALL_ROLES), meetingController.admitParticipant);
router.post('/:meetingId/admit-all', authenticate, authorizeRoles(ALL_ROLES), meetingController.admitAllParticipants);
router.post('/:meetingId/reject', authenticate, authorizeRoles(ALL_ROLES), meetingController.rejectParticipant);
router.get('/:meetingId/participants', authenticate, authorizeRoles(ALL_ROLES), meetingController.getParticipants);
router.get('/:meetingId/messages', optionalAuth, meetingController.getMessages);
router.get('/:meetingId/attendance', authenticate, authorizeRoles(ALL_ROLES), meetingController.getAttendance);
router.get('/:meetingId/attendance/export', authenticate, authorizeRoles(ALL_ROLES), meetingController.exportAttendance);

router.post('/:meetingId/transfer-host', authenticate, authorizeRoles(ALL_ROLES), meetingController.transferHost);
router.post('/:meetingId/cohost', authenticate, authorizeRoles(ALL_ROLES), meetingController.manageCohost);
router.post('/:meetingId/moderate', authenticate, authorizeRoles(ALL_ROLES), meetingController.moderateParticipant);
router.post('/:meetingId/lock', authenticate, authorizeRoles(ALL_ROLES), meetingController.lockMeeting);

module.exports = router;
