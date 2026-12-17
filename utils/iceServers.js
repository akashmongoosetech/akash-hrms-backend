const crypto = require('crypto');

// Shared ICE server configuration for WebRTC (chat calls and meetings).
// Credentials are minted per-request and never shipped in the frontend bundle.
//
// Supported env vars:
//   STUN_SERVER_URL            Comma-separated stun:/stuns: URIs (default: Google STUN)
//   TURN_SERVER_URL            Comma-separated turn:/turns: URIs
//   TURN_STATIC_AUTH_SECRET    coturn-style HMAC secret (short-lived creds)
//   TURN_USERNAME / TURN_CREDENTIAL  Static credentials fallback
//   TURN_CREDENTIALS_URL       Provider endpoint (Xirsys/Twilio style)
//   TURN_CREDENTIALS_API_KEY   Auth header for provider endpoint
//   TURN_CREDENTIAL_TTL_SECONDS TTL for generated/fetched creds (default 3600)

const DEFAULT_STUN_URLS = ['stun:stun.l.google.com:19302'];
const TURN_CREDENTIAL_TTL_SECONDS = Math.min(
  Math.max(parseInt(process.env.TURN_CREDENTIAL_TTL_SECONDS, 10) || 3600, 60),
  24 * 3600,
);

const splitUrls = (value) =>
  String(value || '')
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean);

const expandTurnUrls = (urls) => {
  const expanded = [];
  for (const url of urls) {
    if (url.startsWith('turns:') || url.includes('?transport=')) {
      expanded.push(url);
      continue;
    }
    expanded.push(`${url}?transport=udp`, `${url}?transport=tcp`);
  }
  return [...new Set(expanded)];
};

const buildStunServers = () => {
  const urls = splitUrls(process.env.STUN_SERVER_URL);
  const stunUrls = (urls.length ? urls : DEFAULT_STUN_URLS).filter(
    (url) => url.startsWith('stun:') || url.startsWith('stuns:'),
  );
  return stunUrls.length ? [{ urls: stunUrls }] : [];
};

const buildStaticTurnServer = () => {
  const turnUrls = expandTurnUrls(
    splitUrls(process.env.TURN_SERVER_URL).filter(
      (url) => url.startsWith('turn:') || url.startsWith('turns:'),
    ),
  );
  if (!turnUrls.length) return null;

  const username = process.env.TURN_USERNAME;
  const credential = process.env.TURN_CREDENTIAL || process.env.TURN_PASSWORD;
  if (!username || !credential) return null;

  return { urls: turnUrls, username, credential };
};

const buildHmacTurnServer = (userId) => {
  const secret = process.env.TURN_STATIC_AUTH_SECRET;
  const turnUrls = expandTurnUrls(
    splitUrls(process.env.TURN_SERVER_URL).filter(
      (url) => url.startsWith('turn:') || url.startsWith('turns:'),
    ),
  );
  if (!secret || !turnUrls.length) return null;

  const expiry = Math.floor(Date.now() / 1000) + TURN_CREDENTIAL_TTL_SECONDS;
  const turnUsername = `${expiry}:${userId || 'anonymous'}`;
  const hmac = crypto.createHmac('sha1', secret).update(turnUsername).digest('base64');
  return { urls: turnUrls, username: turnUsername, credential: hmac };
};

let turnCredentialsCache = { at: 0, server: null };
const TURN_CREDENTIALS_CACHE_MS = 30 * 1000;

const fetchTurnCredentialsFromProvider = async () => {
  const url = process.env.TURN_CREDENTIALS_URL;
  if (!url) return null;

  const now = Date.now();
  if (turnCredentialsCache.server && now - turnCredentialsCache.at < TURN_CREDENTIALS_CACHE_MS) {
    return turnCredentialsCache.server;
  }

  const headers = { Accept: 'application/json' };
  if (process.env.TURN_CREDENTIALS_API_KEY) {
    headers.Authorization = `Bearer ${process.env.TURN_CREDENTIALS_API_KEY}`;
  }

  const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  if (!response.ok) {
    throw new Error(`TURN credential provider responded with ${response.status}`);
  }

  const data = await response.json();
  const creds = data?.credential?.username ? data.credential : data;
  if (!creds?.username || !creds?.credential) {
    throw new Error('TURN credential provider returned no credentials');
  }

  const turnUrls = expandTurnUrls(
    splitUrls(process.env.TURN_SERVER_URL).filter(
      (url) => url.startsWith('turn:') || url.startsWith('turns:'),
    ),
  );
  const server = {
    urls: Array.isArray(creds.urls) && creds.urls.length ? creds.urls : turnUrls,
    username: String(creds.username),
    credential: String(creds.credential),
  };
  if (!server.urls.length) {
    throw new Error('TURN_SERVER_URL is not configured for the credential provider');
  }

  turnCredentialsCache = { at: now, server };
  return server;
};

const buildIceServers = async (userId) => {
  const iceServers = buildStunServers();

  // Priority: provider fetch > HMAC time-limited > static env credentials.
  // Provider failures fall back to HMAC/static rather than breaking ICE config.
  let turnServer = null;
  let credentialMode = null;
  if (process.env.TURN_CREDENTIALS_URL) {
    try {
      turnServer = await fetchTurnCredentialsFromProvider();
      credentialMode = 'provider';
    } catch (err) {
      console.warn(
        '[TURN] Credential provider failed, falling back to HMAC/static:',
        err.message,
      );
    }
  }
  if (!turnServer && process.env.TURN_STATIC_AUTH_SECRET) {
    turnServer = buildHmacTurnServer(userId);
    credentialMode = 'hmac';
  }
  if (!turnServer) {
    turnServer = buildStaticTurnServer();
    credentialMode = turnServer ? 'static' : null;
  }

  if (turnServer) iceServers.push(turnServer);

  return {
    iceServers,
    credentialMode,
    ttlSeconds: credentialMode && credentialMode !== 'static' ? TURN_CREDENTIAL_TTL_SECONDS : null,
    expiresAt:
      credentialMode && credentialMode !== 'static'
        ? new Date(Date.now() + TURN_CREDENTIAL_TTL_SECONDS * 1000).toISOString()
        : null,
  };
};

module.exports = { buildIceServers, buildStunServers };
