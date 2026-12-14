const express = require('express');
const router = express.Router();
const upload = require('../middleware/upload');
const authenticate = require('../middleware/auth');
const authorizeRoles = require('../middleware/authorize');
const {
  requestRegularization,
  getRegularizations,
  getRegularizationById,
  updateRegularizationStatus,
  cancelRegularization,
} = require('../controllers/attendanceRegularizationController');

// All routes require authentication
router.use(authenticate);

// Employee requests regularization
router.post('/', upload.single('supportingDocument'), requestRegularization);

// Get regularizations (with filters)
router.get('/', getRegularizations);

// Get single regularization by ID
router.get('/:id', getRegularizationById);

// Update regularization status (Approve/Reject) - Admin, HR, Manager
router.put('/:id/status', authorizeRoles(['Admin', 'SuperAdmin', 'HR', 'Manager']), updateRegularizationStatus);

// Cancel regularization - Employee (own) or Admin
router.delete('/:id', authorizeRoles('Employee'), cancelRegularization);

module.exports = router;