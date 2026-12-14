const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { logAudit } = require('../services/auditService');
const authenticate = require('../middleware/auth');
const authorizeRoles = require('../middleware/authorize');

// All routes require authentication and Admin/SuperAdmin role
router.use(authenticate, authorizeRoles(['Admin', 'SuperAdmin']));

// Get audit logs with filters
router.get('/', async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 50;
    const skip = (page - 1) * limit;

    const query = {};

    if (req.query.actor && mongoose.Types.ObjectId.isValid(req.query.actor)) {
      query.actor = req.query.actor;
    }

    if (req.query.action) {
      query.action = req.query.action;
    }

    if (req.query.entityType) {
      query.entityType = req.query.entityType;
    }

    if (req.query.entityId && mongoose.Types.ObjectId.isValid(req.query.entityId)) {
      query.entityId = req.query.entityId;
    }

    if (req.query.severity) {
      query.severity = req.query.severity;
    }

    if (req.query.status) {
      query.status = req.query.status;
    }

    if (req.query.fromDate || req.query.toDate) {
      query.createdAt = {};
      if (req.query.fromDate) {
        query.createdAt.$gte = new Date(req.query.fromDate);
      }
      if (req.query.toDate) {
        const to = new Date(req.query.toDate);
        to.setHours(23, 59, 59, 999);
        query.createdAt.$lte = to;
      }
    }

    if (req.query.search) {
      query.$or = [
        { actorName: { $regex: req.query.search, $options: 'i' } },
        { entityName: { $regex: req.query.search, $options: 'i' } },
        { description: { $regex: req.query.search, $options: 'i' } },
      ];
    }

    const AuditLog = require('../models/AuditLog');
    const [total, logs] = await Promise.all([
      AuditLog.countDocuments(query),
      AuditLog.find(query)
        .populate('actor', 'firstName lastName email role')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
    ]);

    res.json({
      logs,
      pagination: {
        currentPage: page,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        totalItems: total,
        itemsPerPage: limit,
      },
    });
  } catch (err) {
    console.error('Get audit logs error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Get single audit log
router.get('/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid audit log ID' });
    }

    const AuditLog = require('../models/AuditLog');
    const log = await AuditLog.findById(req.params.id)
      .populate('actor', 'firstName lastName email role');

    if (!log) return res.status(404).json({ message: 'Audit log not found' });

    res.json({ log });
  } catch (err) {
    console.error('Get audit log error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Get audit log statistics
router.get('/stats/summary', async (req, res) => {
  try {
    const AuditLog = require('../models/AuditLog');
    const days = parseInt(req.query.days) || 30;
    const fromDate = new Date();
    fromDate.setDate(fromDate.getDate() - days);

    const [total, byAction, bySeverity, byStatus, byActor] = await Promise.all([
      AuditLog.countDocuments({ createdAt: { $gte: fromDate } }),
      AuditLog.aggregate([
        { $match: { createdAt: { $gte: fromDate } } },
        { $group: { _id: '$action', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 20 },
      ]),
      AuditLog.aggregate([
        { $match: { createdAt: { $gte: fromDate } } },
        { $group: { _id: '$severity', count: { $sum: 1 } } },
      ]),
      AuditLog.aggregate([
        { $match: { createdAt: { $gte: fromDate } } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      AuditLog.aggregate([
        { $match: { createdAt: { $gte: fromDate } } },
        { $group: { _id: '$actor', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 10 },
        { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'actor' } },
        { $unwind: '$actor' },
        { $project: { _id: 1, count: 1, 'actor.firstName': 1, 'actor.lastName': 1, 'actor.email': 1 } },
      ]),
    ]);

    res.json({
      total,
      byAction,
      bySeverity,
      byStatus,
      topActors: byActor,
      periodDays: days,
    });
  } catch (err) {
    console.error('Audit stats error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Export audit logs (CSV)
router.get('/export/csv', async (req, res) => {
  try {
    const query = {};

    if (req.query.fromDate || req.query.toDate) {
      query.createdAt = {};
      if (req.query.fromDate) {
        query.createdAt.$gte = new Date(req.query.fromDate);
      }
      if (req.query.toDate) {
        const to = new Date(req.query.toDate);
        to.setHours(23, 59, 59, 999);
        query.createdAt.$lte = to;
      }
    }

    if (req.query.action) query.action = req.query.action;
    if (req.query.actor && mongoose.Types.ObjectId.isValid(req.query.actor)) query.actor = req.query.actor;
    if (req.query.entityType) query.entityType = req.query.entityType;
    if (req.query.severity) query.severity = req.query.severity;

    const AuditLog = require('../models/AuditLog');
    const logs = await AuditLog.find(query)
      .populate('actor', 'firstName lastName email role')
      .sort({ createdAt: -1 })
      .limit(10000); // Cap export at 10k records

    // Convert to CSV
    const headers = [
      'Timestamp',
      'Actor ID',
      'Actor Name',
      'Actor Role',
      'Action',
      'Description',
      'Entity Type',
      'Entity ID',
      'Entity Name',
      'Severity',
      'Status',
      'IP Address',
      'Request Path',
      'Request Method',
      'Changes',
      'Error Message',
    ];

    const rows = logs.map(log => [
      log.createdAt.toISOString(),
      log.actor?.toString() || '',
      log.actorName || '',
      log.actorRole || '',
      log.action,
      (log.description || '').replace(/"/g, '""'),
      log.entityType || '',
      log.entityId?.toString() || '',
      log.entityName || '',
      log.severity,
      log.status,
      log.actorIp || '',
      log.requestPath || '',
      log.requestMethod || '',
      log.changes ? JSON.stringify(log.changes).replace(/"/g, '""') : '',
      (log.errorMessage || '').replace(/"/g, '""'),
    ]);

    const csv = [headers.join(','), ...rows.map(r => r.map(v => `"${v}"`).join(','))].join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="audit-logs-${new Date().toISOString().split('T')[0]}.csv"`);
    res.send(csv);
  } catch (err) {
    console.error('Export audit logs error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;