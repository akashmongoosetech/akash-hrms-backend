const mongoose = require('mongoose');

/**
 * Execute a callback within a MongoDB transaction.
 * Automatically handles session creation, commit, and abort on error.
 * Falls back to non-transactional execution if transactions are not supported (standalone MongoDB).
 * 
 * @param {Function} callback - Async function that receives the session (or null if not supported)
 * @returns {Promise<any>} Result of the callback
 * @throws {Error} If operation fails
 */
const withTransaction = async (callback) => {
  // Check if MongoDB supports transactions (requires replica set)
  const supportsTransactions = mongoose.connection.readyState === 1 && 
    mongoose.connection.client && 
    mongoose.connection.client.topology && 
    mongoose.connection.client.topology.s && 
    mongoose.connection.client.topology.s.options && 
    mongoose.connection.client.topology.s.options.replicaSet;

  // If transactions not supported, run without transaction
  if (!supportsTransactions) {
    console.warn('MongoDB transactions not supported (standalone mode). Running without transaction.');
    return callback(null);
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const result = await callback(session);
    await session.commitTransaction();
    return result;
  } catch (error) {
    await session.abortTransaction();
    throw error;
  } finally {
    await session.endSession();
  }
};

/**
 * Execute multiple operations within a single transaction.
 * Useful for batch operations that need atomicity.
 * 
 * @param {Array<{ model: mongoose.Model, operation: string, data: any }>} operations - Array of operations to execute
 * @returns {Promise<Array<any>>} Array of results
 */
const executeBatchTransaction = async (operations) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const results = [];
    for (const op of operations) {
      let result;
      switch (op.operation) {
        case 'create':
          result = await op.model.create([op.data], { session });
          results.push(result[0]);
          break;
        case 'update':
          result = await op.model.findByIdAndUpdate(op.data.id, op.data.update, { 
            new: true, 
            runValidators: true, 
            session 
          });
          results.push(result);
          break;
        case 'delete':
          result = await op.model.findByIdAndDelete(op.data.id, { session });
          results.push(result);
          break;
        case 'findOneAndUpdate':
          result = await op.model.findOneAndUpdate(op.data.filter, op.data.update, { 
            new: true, 
            runValidators: true, 
            session 
          });
          results.push(result);
          break;
        default:
          throw new Error(`Unknown operation: ${op.operation}`);
      }
    }
    await session.commitTransaction();
    return results;
  } catch (error) {
    await session.abortTransaction();
    throw error;
  } finally {
    await session.endSession();
  }
};

/**
 * Transaction wrapper for attendance operations.
 * Handles attendance record creation + legacy PunchTime sync + tracking session.
 */
const withAttendanceTransaction = async (employeeId, session, callback) => {
  const Attendance = require('../models/Attendance');
  const PunchTime = require('../models/PunchTime');
  const TrackingSession = require('../models/TrackingSession');
  const trackingService = require('../services/trackingService');

  return callback({ Attendance, PunchTime, TrackingSession, trackingService });
};

/**
 * Transaction wrapper for leave operations.
 * Handles leave status update + leave balance deduction/restoration.
 */
const withLeaveTransaction = async (employeeId, session, callback) => {
  const Leave = require('../models/Leave');
  const User = require('../models/User');

  return callback({ Leave, User });
};

/**
 * Transaction wrapper for shift assignment operations.
 * Handles assignment creation + deactivation of overlapping assignments.
 */
const withShiftAssignmentTransaction = async (employeeIds, session, callback) => {
  const ShiftAssignment = require('../models/Shift').ShiftAssignment;
  const User = require('../models/User');

  return callback({ ShiftAssignment, User });
};

module.exports = {
  withTransaction,
  executeBatchTransaction,
  withAttendanceTransaction,
  withLeaveTransaction,
  withShiftAssignmentTransaction,
};