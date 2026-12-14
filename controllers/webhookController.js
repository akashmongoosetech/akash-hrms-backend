const crypto = require('crypto');
const { logEmailDelivered, logEmailFailed } = require('../services/email/emailLogger');
const config = require('../config/email');

function verifyWebhookSignature(payload, signature) {
  if (!config.webhookSecret) {
    console.warn('[Brevo Webhook] No webhook secret configured, skipping verification');
    return true;
  }

  const expectedSignature = crypto
    .createHmac('sha256', config.webhookSecret)
    .update(payload, 'utf8')
    .digest('hex');

  return crypto.timingSafeEqual(
    Buffer.from(signature, 'hex'),
    Buffer.from(expectedSignature, 'hex')
  );
}

async function handleBrevoWebhook(req, res) {
  try {
    const signature = req.headers['x-brevo-signature'] || req.headers['x-brevo-signature-v2'];
    
    if (signature && !verifyWebhookSignature(JSON.stringify(req.body), signature)) {
      console.warn('[Brevo Webhook] Invalid signature');
      return res.status(401).json({ error: 'Invalid signature' });
    }

    const events = Array.isArray(req.body) ? req.body : [req.body];
    
    for (const event of events) {
      await processEvent(event);
    }

    res.json({ success: true, processed: events.length });
  } catch (error) {
    console.error('[Brevo Webhook] Error processing webhook:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

async function processEvent(event) {
  const { event: eventType, messageId, email, timestamp } = event;
  
  if (!messageId) {
    console.warn('[Brevo Webhook] Event missing messageId:', eventType);
    return;
  }

  try {
    switch (eventType) {
      case 'sent':
        await logEmailSentByMessageId(messageId);
        break;
      case 'delivered':
        await logEmailDeliveredByMessageId(messageId);
        break;
      case 'opened':
        console.log('[Brevo Webhook] Email opened:', messageId);
        break;
      case 'clicked':
        console.log('[Brevo Webhook] Email clicked:', messageId);
        break;
      case 'soft_bounce':
        await logEmailFailedByMessageId(messageId, 'Soft bounce');
        break;
      case 'hard_bounce':
        await logEmailFailedByMessageId(messageId, 'Hard bounce');
        break;
      case 'blocked':
        await logEmailFailedByMessageId(messageId, 'Blocked by provider');
        break;
      case 'invalid_email':
        await logEmailFailedByMessageId(messageId, 'Invalid email address');
        break;
      case 'error':
        await logEmailFailedByMessageId(messageId, `Delivery error: ${event.reason || 'Unknown'}`);
        break;
      case 'unsubscribed':
        console.log('[Brevo Webhook] Unsubscribed:', messageId);
        break;
      case 'spam_complaint':
        console.log('[Brevo Webhook] Spam complaint:', messageId);
        break;
      default:
        console.log('[Brevo Webhook] Unhandled event type:', eventType);
    }
  } catch (error) {
    console.error(`[Brevo Webhook] Error processing ${eventType}:`, error.message);
  }
}

async function logEmailSentByMessageId(messageId) {
  const EmailLog = require('../models/EmailLog');
  await EmailLog.findOneAndUpdate(
    { messageId },
    { status: 'SENT', sentAt: new Date() }
  );
}

async function logEmailDeliveredByMessageId(messageId) {
  const EmailLog = require('../models/EmailLog');
  await EmailLog.findOneAndUpdate(
    { messageId },
    { status: 'DELIVERED', deliveredAt: new Date() }
  );
}

async function logEmailFailedByMessageId(messageId, errorMessage) {
  const EmailLog = require('../models/EmailLog');
  const log = await EmailLog.findOne({ messageId });
  if (!log) return;

  const newRetryCount = (log.retryCount || 0) + 1;
  const status = ['hard_bounce', 'blocked', 'invalid_email'].includes(eventType) ? 'FAILED' : 
                 newRetryCount >= 3 ? 'FAILED' : 'RETRYING';

  await EmailLog.findOneAndUpdate(
    { messageId },
    { status, errorMessage, retryCount: newRetryCount }
  );
}

module.exports = {
  handleBrevoWebhook,
};