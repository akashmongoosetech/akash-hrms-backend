require('dotenv').config();

const requiredVars = ['BREVO_API_KEY', 'BREVO_SENDER_EMAIL', 'BREVO_SENDER_NAME'];
const missing = requiredVars.filter((v) => !process.env[v]);

if (missing.length) {
  console.error('[Email Config] Missing required environment variables:', missing.join(', '));
  console.error('[Email Config] Email sending will be disabled until configured.');
}

const config = {
  brevoApiKey: process.env.BREVO_API_KEY || '',
  senderEmail: process.env.BREVO_SENDER_EMAIL || 'hrd@sosapient.in',
  senderName: process.env.BREVO_SENDER_NAME || 'SoSapient Inc.',
  webhookSecret: process.env.BREVO_WEBHOOK_SECRET || '',
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',
  apiBaseUrl: 'https://api.brevo.com/v3',
  isConfigured: missing.length === 0,
};

function validateEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

if (config.isConfigured && !validateEmail(config.senderEmail)) {
  console.error('[Email Config] Invalid sender email format:', config.senderEmail);
}

module.exports = config;