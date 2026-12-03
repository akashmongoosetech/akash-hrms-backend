/**
 * Server-side chat presence registry.
 *
 * Presence is tracked per authenticated socket (one entry per browser tab or
 * device), never per user only. That is what makes multi-tab / multi-device
 * behaviour correct:
 *
 *   - Every socket carries its own current section, active conversation and
 *     visibility flag.
 *   - A user is online while at least one of their sockets is still connected
 *     to Socket.IO (or, as a fallback, still heartbeating).
 *   - A user is "actively viewing" a 1:1 conversation only when a socket is in
 *     the Chat section, the tab is visible, and the exact conversation partner
 *     id is open.
 *
 * Liveness rules (important for background tabs):
 *
 *   - Browsers throttle timers in hidden tabs, so a missing heartbeat does NOT
 *     mean the user left. A socket that is still in the Socket.IO registry is
 *     therefore always considered live.
 *   - SESSION_TTL_MS only applies to sessions whose socket is no longer in the
 *     Socket.IO registry (e.g. a device that slept and never completed the
 *     TCP teardown). Those are reaped by sweepStaleSessions().
 *
 * The registry is intentionally in-process (the same model the rest of this
 * app uses for Socket.IO). If the API is ever scaled horizontally this module
 * is the only place that needs to be backed by Redis.
 */

// userId -> Map<socketId, session>
const presenceByUser = new Map();

// userId -> epoch ms when the user last transitioned to offline. Kept so an
// offline contact can render a truthful "last seen" timestamp instead of
// "just now" every time presence is re-synced.
const lastSeenByUser = new Map();

// A session whose socket is gone and which has not heartbeated for this long
// is considered stale. The client heartbeats every 25s, so 75s tolerates two
// lost beats before a dead socket is reaped.
const SESSION_TTL_MS = 75 * 1000;

// Injected by server.js so liveness can be checked against the live Socket.IO
// registry. When it is not configured the registry falls back to heartbeats
// (which keeps this module usable in isolation, e.g. in tests).
let isSocketAliveChecker = null;

const configurePresence = ({ isSocketAlive } = {}) => {
  isSocketAliveChecker = typeof isSocketAlive === 'function' ? isSocketAlive : null;
};

const normalizeUserId = (userId) => {
  const value = userId ? String(userId) : '';
  return /^[a-f\d]{24}$/i.test(value) ? value : null;
};

const normalizeSection = (section) =>
  typeof section === 'string' && section.trim()
    ? section.trim().toLowerCase().slice(0, 32)
    : null;

const normalizeConversationId = (conversationId) => {
  if (!conversationId) return null;
  const value = String(conversationId);
  // Conversation ids are the other participant's Mongo ObjectId. Anything else
  // is ignored so a malformed client payload cannot create a bogus "viewing"
  // state.
  return /^[a-f\d]{24}$/i.test(value) ? value : null;
};

const normalizeDeviceSessionId = (deviceSessionId) => {
  if (typeof deviceSessionId !== 'string') return null;
  const value = deviceSessionId.trim();
  return value ? value.slice(0, 128) : null;
};

/**
 * A session counts as live when its socket is still connected to Socket.IO.
 * Only sessions without a connected socket fall back to heartbeat freshness,
 * which prevents background-tab timer throttling from faking an offline state.
 */
const isLive = (session, now = Date.now()) => {
  if (!session) return false;
  if (isSocketAliveChecker && isSocketAliveChecker(session.socketId)) return true;
  return now - (session.lastHeartbeat || 0) <= SESSION_TTL_MS;
};

// Kept as an alias so older call sites keep reading naturally.
const isFresh = isLive;

const getUserSockets = (userId) => {
  const key = normalizeUserId(userId);
  if (!key) return null;
  const sockets = presenceByUser.get(key);
  if (!sockets || !sockets.size) {
    if (sockets) presenceByUser.delete(key);
    return null;
  }
  return sockets;
};

const noteUserOffline = (userId) => {
  const key = normalizeUserId(userId);
  if (key) lastSeenByUser.set(key, Date.now());
};

const registerSocket = ({
  userId,
  role = null,
  socketId,
  deviceSessionId = null,
} = {}) => {
  const userKey = normalizeUserId(userId);
  const socketKey = socketId ? String(socketId) : '';
  if (!userKey || !socketKey) return null;

  let sockets = presenceByUser.get(userKey);
  if (!sockets) {
    sockets = new Map();
    presenceByUser.set(userKey, sockets);
  }

  const now = Date.now();
  const existing = sockets.get(socketKey);
  const session = {
    userId: userKey,
    role: role || existing?.role || null,
    socketId: socketKey,
    deviceSessionId:
      normalizeDeviceSessionId(deviceSessionId) || existing?.deviceSessionId || null,
    isOnline: true,
    currentSection: existing?.currentSection ?? null,
    activeConversationId: existing?.activeConversationId ?? null,
    visible: existing?.visible ?? true,
    connectedAt: existing?.connectedAt || now,
    lastSeen: now,
    lastHeartbeat: now,
  };

  sockets.set(socketKey, session);
  // The user is (back) online, so the stored offline timestamp is stale.
  lastSeenByUser.delete(userKey);
  return { ...session };
};

/**
 * Merge presence fields for one socket. Fields that are not supplied are left
 * untouched, which lets a heartbeat update only `visible` without clearing the
 * active conversation.
 */
const updateSocketPresence = (userId, socketId, updates = {}) => {
  const userKey = normalizeUserId(userId);
  const socketKey = socketId ? String(socketId) : '';
  if (!userKey || !socketKey) return null;

  let sockets = presenceByUser.get(userKey);
  if (!sockets) {
    sockets = new Map();
    presenceByUser.set(userKey, sockets);
  }

  const now = Date.now();
  const existing = sockets.get(socketKey) || {
    userId: userKey,
    role: null,
    socketId: socketKey,
    deviceSessionId: null,
    isOnline: true,
    currentSection: null,
    activeConversationId: null,
    visible: true,
    connectedAt: now,
    lastSeen: now,
    lastHeartbeat: now,
  };

  const hasSection = Object.prototype.hasOwnProperty.call(updates, 'section');
  const hasConversation = Object.prototype.hasOwnProperty.call(
    updates,
    'conversationId',
  );
  const hasVisible = Object.prototype.hasOwnProperty.call(updates, 'visible');

  const session = {
    ...existing,
    isOnline: true,
    lastSeen: now,
    lastHeartbeat: now,
  };

  if (hasSection) session.currentSection = normalizeSection(updates.section);
  if (hasConversation) {
    session.activeConversationId = normalizeConversationId(updates.conversationId);
  }
  if (hasVisible) session.visible = updates.visible !== false;

  // Any update is also a heartbeat: a client that is actively reporting its
  // location cannot be considered stale. A session resurrected this way (for
  // example after the sweep reaped it) brings the user back online.
  sockets.set(socketKey, session);
  lastSeenByUser.delete(userKey);
  return { ...session };
};

const heartbeat = (userId, socketId, updates = {}) =>
  updateSocketPresence(userId, socketId, updates);

const removeSocket = (userId, socketId) => {
  const userKey = normalizeUserId(userId);
  const socketKey = socketId ? String(socketId) : '';
  if (!userKey || !socketKey) return { removed: false, userWentOffline: false };

  const sockets = presenceByUser.get(userKey);
  if (!sockets) return { removed: false, userWentOffline: false };

  const removed = sockets.delete(socketKey);
  const userWentOffline = sockets.size === 0;
  if (userWentOffline) {
    presenceByUser.delete(userKey);
    noteUserOffline(userKey);
  }

  return { removed, userWentOffline };
};

const getSession = (userId, socketId) => {
  const sockets = getUserSockets(userId);
  if (!sockets) return null;
  const session = sockets.get(String(socketId));
  return session && isLive(session) ? { ...session } : null;
};

const getUserSessions = (userId) => {
  const sockets = getUserSockets(userId);
  if (!sockets) return [];
  const now = Date.now();
  return [...sockets.values()]
    .filter((session) => isLive(session, now))
    .map((session) => ({ ...session }));
};

const isUserOnline = (userId) => getUserSessions(userId).length > 0;

/**
 * Returns the socket ids for a user that are currently looking at the exact
 * conversation with `conversationPartnerId`.
 */
const getSessionsViewingConversation = (userId, conversationPartnerId) => {
  const partnerId = normalizeConversationId(conversationPartnerId);
  if (!partnerId) return [];

  return getUserSessions(userId)
    .filter(
      (session) =>
        session.visible !== false &&
        session.currentSection === 'chat' &&
        session.activeConversationId === partnerId,
    )
    .map((session) => session.socketId);
};

const isUserActivelyViewingConversation = (userId, conversationPartnerId) =>
  getSessionsViewingConversation(userId, conversationPartnerId).length > 0;

/**
 * Remove sessions whose socket is gone and whose heartbeat expired. Returns the
 * user ids that transitioned from online to offline so callers can broadcast
 * presence changes.
 */
const sweepStaleSessions = (now = Date.now()) => {
  const wentOffline = [];

  for (const [userId, sockets] of presenceByUser.entries()) {
    for (const [socketId, session] of sockets.entries()) {
      if (!isLive(session, now)) sockets.delete(socketId);
    }
    if (!sockets.size) {
      presenceByUser.delete(userId);
      noteUserOffline(userId);
      wentOffline.push(userId);
    }
  }

  return wentOffline;
};

/**
 * Full internal snapshot. Includes socket ids because the server needs them
 * for notification suppression and call fan-out. NEVER send this to clients.
 */
const getPresenceSnapshot = (userId) => {
  const sessions = getUserSessions(userId);
  return {
    userId: normalizeUserId(userId),
    isOnline: sessions.length > 0,
    sessions: sessions.map((session) => ({
      socketId: session.socketId,
      role: session.role,
      deviceSessionId: session.deviceSessionId,
      currentSection: session.currentSection,
      activeConversationId: session.activeConversationId,
      visible: session.visible,
      lastSeen: new Date(session.lastSeen).toISOString(),
      lastHeartbeat: new Date(session.lastHeartbeat).toISOString(),
    })),
  };
};

/**
 * Client-safe presence payload. Contains no socket ids or device identifiers,
 * so it can be broadcast to every connected client without leaking internals.
 */
const getPresencePayload = (userId, status = null) => {
  const key = normalizeUserId(userId);
  const sessions = key ? getUserSessions(key) : [];
  const isOnline = sessions.length > 0;

  let lastSeenMs = null;
  if (isOnline) {
    lastSeenMs = sessions.reduce(
      (latest, session) => Math.max(latest, session.lastSeen || 0),
      0,
    );
  } else if (key && lastSeenByUser.has(key)) {
    lastSeenMs = lastSeenByUser.get(key);
  }

  return {
    userId: key,
    isOnline,
    status: status || (isOnline ? 'online' : 'offline'),
    lastSeen: lastSeenMs ? new Date(lastSeenMs).toISOString() : null,
    sessionCount: sessions.length,
  };
};

/**
 * Batch variant used to answer a `chat:presence:sync` request for one client.
 */
const getPresencePayloads = (userIds = []) => {
  const seen = new Set();
  const payloads = [];
  for (const rawId of userIds) {
    const key = normalizeUserId(rawId);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    payloads.push(getPresencePayload(key));
  }
  return payloads;
};

/**
 * Broadcast the current presence for `userId` to every connected client.
 * `status` is an optional presence state override (online|away|busy|dnd|offline).
 */
const broadcastPresenceChange = (io, userId, status = null) => {
  if (!io || !userId) return;
  io.emit('user:presence:change', getPresencePayload(userId, status));
};

module.exports = {
  SESSION_TTL_MS,
  configurePresence,
  registerSocket,
  setSocketPresence: updateSocketPresence,
  updateSocketPresence,
  heartbeat,
  removeSocket,
  clearSocketPresence: removeSocket,
  getSession,
  getUserSessions,
  isUserOnline,
  getSessionsViewingConversation,
  isUserActivelyViewingConversation,
  sweepStaleSessions,
  getPresenceSnapshot,
  getPresencePayload,
  getPresencePayloads,
  broadcastPresenceChange,
  normalizeUserId,
  normalizeSection,
  normalizeConversationId,
  normalizeDeviceSessionId,
};
