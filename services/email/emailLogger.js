const EmailLog = require('../../models/EmailLog');

async function logEmailInit(data) {
  try {
    const emailLog = new EmailLog({
      ...data,
      status: 'QUEUED',
      provider: 'brevo',
      createdAt: new Date(),
    });
    await emailLog.save();
    return emailLog._id;
  } catch (error) {
    console.error('[Email Logger] Failed to log email init:', error.message);
    throw error;
  }
}

async function logEmailSent(logId, messageId) {
  try {
    await EmailLog.findByIdAndUpdate(logId, {
      status: 'SENT',
      messageId,
      sentAt: new Date(),
    });
  } catch (error) {
    console.error('[Email Logger] Failed to update email sent:', error.message);
  }
}

async function logEmailDelivered(logId) {
  try {
    await EmailLog.findByIdAndUpdate(logId, {
      status: 'DELIVERED',
      deliveredAt: new Date(),
    });
  } catch (error) {
    console.error('[Email Logger] Failed to update email delivered:', error.message);
  }
}

async function logEmailFailed(logId, errorMessage) {
  try {
    const log = await EmailLog.findById(logId);
    if (!log) return;

    const newRetryCount = (log.retryCount || 0) + 1;
    const status = newRetryCount >= 3 ? 'FAILED' : 'RETRYING';

    await EmailLog.findByIdAndUpdate(logId, {
      status,
      errorMessage,
      retryCount: newRetryCount,
    });
  } catch (error) {
    console.error('[Email Logger] Failed to update email failed:', error.message);
  }
}

async function logEmailRetry(logId) {
  try {
    await EmailLog.findByIdAndUpdate(logId, {
      status: 'RETRYING',
      $inc: { retryCount: 1 },
    });
  } catch (error) {
    console.error('[Email Logger] Failed to update email retry:', error.message);
  }
}

async function getEmailLogs(filters = {}, options = {}) {
  const { page = 1, limit = 20, sort = { createdAt: -1 } } = options;
  const skip = (page - 1) * limit;

  const query = {};
  if (filters.emailType) query.emailType = filters.emailType;
  if (filters.status) query.status = filters.status;
  if (filters.recipientEmail) query.recipientEmail = filters.recipientEmail;
  if (filters.relatedEntityType) query.relatedEntityType = filters.relatedEntityType;
  if (filters.relatedEntityId) query.relatedEntityId = filters.relatedEntityId;
  if (filters.fromDate || filters.toDate) {
    query.createdAt = {};
    if (filters.fromDate) query.createdAt.$gte = new Date(filters.fromDate);
    if (filters.toDate) query.createdAt.$lte = new Date(filters.toDate);
  }

  const [logs, total] = await Promise.all([
    EmailLog.find(query).sort(sort).skip(skip).limit(limit),
    EmailLog.countDocuments(query),
  ]);

  return {
    logs,
    pagination: {
      currentPage: page,
      totalPages: Math.ceil(total / limit),
      totalItems: total,
      itemsPerPage: limit,
    },
  };
}

async function getEmailStats() {
  const stats = await EmailLog.aggregate([
    {
      $group: {
        _id: '$status',
        count: { $sum: 1 },
      },
    },
  ]);

  const result = {
    total: 0,
    queued: 0,
    sent: 0,
    delivered: 0,
    failed: 0,
    bounced: 0,
    retrying: 0,
  };

  stats.forEach((s) => {
    result[s._id.toLowerCase()] = s.count;
    result.total += s.count;
  });

  const last24Hours = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const recentStats = await EmailLog.aggregate([
    { $match: { createdAt: { $gte: last24Hours } } },
    {
      $group: {
        _id: '$status',
        count: { $sum: 1 },
      },
    },
  ]);

  result.last24Hours = {
    total: 0,
    sent: 0,
    delivered: 0,
    failed: 0,
    bounced: 0,
  };
  recentStats.forEach((s) => {
    result.last24Hours[s._id.toLowerCase()] = s.count;
    result.last24Hours.total += s.count;
  });

  return result;
}

module.exports = {
  logEmailInit,
  logEmailSent,
  logEmailDelivered,
  logEmailFailed,
  logEmailRetry,
  getEmailLogs,
  getEmailStats,
};