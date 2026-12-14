const express = require('express');
const router = express.Router();
const { handleBrevoWebhook } = require('../controllers/webhookController');

router.post('/brevo', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    req.body = JSON.parse(req.body.toString());
    await handleBrevoWebhook(req, res);
  } catch (error) {
    console.error('[Webhook] Error parsing webhook body:', error);
    res.status(400).json({ error: 'Invalid JSON payload' });
  }
});

module.exports = router;