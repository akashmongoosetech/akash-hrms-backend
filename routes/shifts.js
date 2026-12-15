const express = require('express');
const router = express.Router();
const authenticate = require('../middleware/auth');
const authorizeRoles = require('../middleware/authorize');
const {
  createShift,
  getShifts,
  getShiftById,
  updateShift,
  deleteShift,
  assignShift,
  getShiftAssignments,
  deactivateShiftAssignment,
  getMyCurrentShift,
} = require('../controllers/shiftController');

// All routes require authentication
router.use(authenticate);

// Employee: Get current shift
router.get('/my-shift', getMyCurrentShift);

// Shift assignments (must be registered before '/:id' so Express does not
// capture the literal segments 'assignments'/'assign' as a shift ID)
router.get('/assignments', authorizeRoles(['Admin', 'SuperAdmin', 'HR', 'Manager']), getShiftAssignments);
router.post('/assign', authorizeRoles(['Admin', 'SuperAdmin', 'HR']), assignShift);
router.delete('/assignments/:id', authorizeRoles(['Admin', 'SuperAdmin', 'HR', 'Manager']), deactivateShiftAssignment);

// Admin/HR: Shift CRUD
router.get('/', authorizeRoles(['Admin', 'SuperAdmin', 'HR']), getShifts);
router.post('/', authorizeRoles(['Admin', 'SuperAdmin', 'HR']), createShift);
router.get('/:id', authorizeRoles(['Admin', 'SuperAdmin', 'HR']), getShiftById);
router.put('/:id', authorizeRoles(['Admin', 'SuperAdmin', 'HR']), updateShift);
router.delete('/:id', authorizeRoles(['Admin', 'SuperAdmin']), deleteShift);

module.exports = router;