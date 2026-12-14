const axios = require('axios');
const config = require('../../config/email');

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;
const TIMEOUT_MS = 10000;

const client = axios.create({
  baseURL: config.apiBaseUrl,
  timeout: TIMEOUT_MS,
  headers: {
    'Content-Type': 'application/json',
    'api-key': config.brevoApiKey,
  },
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableError(error) {
  if (!error.response) return true;
  const status = error.response.status;
  return status === 429 || status >= 500;
}

async function sendEmail(payload) {
  if (!config.isConfigured) {
    throw new Error('Brevo not configured: missing BREVO_API_KEY or sender details');
  }

  let lastError;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await client.post('/smtp/email', payload);
      return response.data;
    } catch (error) {
      lastError = error;
      if (attempt < MAX_RETRIES && isRetryableError(error)) {
        const delay = BASE_DELAY_MS * Math.pow(2, attempt);
        console.warn(`[Brevo] Attempt ${attempt + 1} failed, retrying in ${delay}ms:`, error.message);
        await sleep(delay);
        continue;
      }
      break;
    }
  }

  const message = lastError?.response?.data?.message || lastError?.message || 'Unknown Brevo error';
  const status = lastError?.response?.status;
  const error = new Error(`Brevo API error: ${message}`);
  error.status = status;
  error.brevoResponse = lastError?.response?.data;
  throw error;
}

module.exports = { sendEmail };