require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs');
const http = require('http');
const jwt = require('jsonwebtoken');
const socketIo = require('socket.io');
const webpush = require('web-push');
const cron = require('node-cron');
const connectDB = require('./config/db');
const trackingService = require('./services/trackingService');
const PunchTime = require('./models/PunchTime');
const Report = require('./models/Report');
const User = require('./models/User');
const Attendance = require('./models/Attendance');
const TrackingSession = require('./models/TrackingSession');
const Call = require('./models/Call');
const Message = require('./models/Message');

/**
 * Minimal sliding-window rate limiter, stored on the socket object so its
 * bookkeeping is garbage collected together with the socket. Used for events
 * that are cheap to abuse (call spam, typing spam).
 */
const allowEvent = (socket, key, max, windowMs = 10 * 1000) => {
  const now = Date.now();
  if (!socket.__rateLimits) socket.__rateLimits = new Map();
  const bucket = socket.__rateLimits.get(key);
  if (!bucket || now - bucket.start >= windowMs) {
    socket.__rateLimits.set(key, { start: now, count: 1 });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= max;
};
const {
  registerSocket,
  updateSocketPresence,
  removeSocket,
  sweepStaleSessions,
  normalizeConversationId,
  normalizeUserId,
  getUserSessions,
  isUserOnline,
  getPresencePayloads,
  broadcastPresenceChange,
  configurePresence,
} = require('./services/chatPresence');

// ---------------------------------------------------------------------------
// Allowed browser origins. `CORS_ORIGINS` (comma separated) overrides the
// built-in list so deployments never have to fork server.js to add a domain.
// ---------------------------------------------------------------------------
const DEFAULT_CORS_ORIGINS = [
  'http://localhost:5173',
  'https://hrms.sosapient.in',
  'https://akash-hrms-frontend.onrender.com',
  'https://hrms.akashraikwar.in',
];
const envCorsOrigins = String(process.env.CORS_ORIGINS || process.env.FRONTEND_URL || '')
  .split(',')
  .map((origin) => origin.trim().replace(/\/$/, ''))
  .filter(Boolean);
const corsOrigins = [...new Set([...envCorsOrigins, ...DEFAULT_CORS_ORIGINS])];

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: corsOrigins, // Frontend URLs for development and production
    methods: ['GET', 'POST'],
    credentials: true,
  },
});

// Presence liveness is judged against the live Socket.IO registry so a hidden
// browser tab (whose timers are throttled) can never be reaped while its
// socket is still connected.
configurePresence({
  isSocketAlive: (socketId) => io.sockets.sockets.has(String(socketId)),
});

app.use(cors({
  origin: corsOrigins,
  credentials: true
}));
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'", "https:", "wss:"],
      fontSrc: ["'self'", "data:"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
    },
  },
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// serve uploads
app.use('/api/uploads', express.static(path.join(__dirname, 'uploads')));

// connect DB
connectDB(process.env.MONGO_URI || 'mongodb://localhost:27017/hrms');

// Ensure uploads directory exists
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Configure web-push. The VAPID keys live only in the environment: pushing is
// disabled (with a clear log line) instead of shipping a private key in source.
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    'mailto:akash.profilics@gmail.com',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY,
  );
} else {
  console.warn('VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not set: web push disabled.');
}

// ---------------------------------------------------------------------------
// In-memory call registry (server-authoritative call state).
//
// One entry per active call, keyed by call id. Each entry tracks the two
// participants, the call type, current status, timestamps and the socket ids
// currently ringing/connected. Media itself flows peer-to-peer via WebRTC;
// this registry only carries signaling state and call history metadata.
//
// Persisted to MongoDB via the `Call` model so missed/ended calls survive
// server restarts and are visible on next login.
// ---------------------------------------------------------------------------
const CALL_ANSWER_TIMEOUT_MS = (() => {
  // Configurable so deployments can tune the "missed" window (30–45s is the
  // typical WhatsApp-like range). Invalid values fall back to 30s.
  const raw = Number(process.env.CALL_ANSWER_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw < 5000 || raw > 120000) return 30 * 1000;
  return Math.round(raw);
})();

// callId -> call entry
const activeCalls = new Map();

const normalizeCallType = (type) =>
  typeof type === 'string' && (type === 'voice' || type === 'video') ? type : 'voice';

const createCallEntry = ({
  callId,
  callerId,
  receiverId,
  callType,
  callerSocketId,
  receiverSocketIds = [],
}) => {
  const now = new Date();
  const entry = {
    callId,
    callerId: String(callerId),
    receiverId: String(receiverId),
    callType: normalizeCallType(callType),
    callStatus: 'calling',
    startedAt: now,
    answeredAt: null,
    endedAt: null,
    duration: null,
    missedAt: null,
    rejectedAt: null,
    callerSocketId,
    receiverSocketIds: Array.from(new Set(receiverSocketIds.filter(Boolean))),
    answeredBySocketId: null,
    answerTimeoutTimer: null,
  };
  activeCalls.set(callId, entry);
  return entry;
};

const getCall = (callId) => activeCalls.get(String(callId));

const getActiveCallForUser = (userId) => {
  const id = String(userId);
  for (const entry of activeCalls.values()) {
    if (
      (entry.callerId === id || entry.receiverId === id) &&
      !['ended', 'rejected', 'cancelled', 'missed', 'failed'].includes(entry.callStatus)
    ) {
      return entry;
    }
  }
  return null;
};

/** Call states in which nothing may be relayed and no call is "live". */
const TERMINAL_CALL_STATUSES = ['ended', 'rejected', 'cancelled', 'missed', 'failed'];

const clearAnswerTimeout = (entry) => {
  if (entry.answerTimeoutTimer) {
    clearTimeout(entry.answerTimeoutTimer);
    entry.answerTimeoutTimer = null;
  }
};

/**
 * Payload shared by every end-of-call path so both peers (and their other
 * tabs) always receive the same shape. `callerId`/`receiverId` are always
 * included: the client must never have to infer who is who from the call id.
 */
const callEventPayload = (entry, extra = {}) => ({
  callId: entry.callId,
  callerId: entry.callerId,
  receiverId: entry.receiverId,
  callType: entry.callType,
  ...extra,
});

/**
 * Emit a call event to every tab of both participants.
 *
 * User rooms (instead of individual socket ids) are used on purpose: a user
 * with two tabs must see the same call state on both, and a tab that is not
 * part of the call simply ignores events whose call id it does not know.
 */
const emitCallEvent = (io, entry, event, payload) => {
  if (!io || !entry) return;
  io.to(entry.callerId).to(entry.receiverId).emit(event, callEventPayload(entry, payload));
};

/**
 * Close a call for good: stop the answer timer, persist the final status to
 * MongoDB, notify both participants, then drop the in-memory entry.
 *
 * Every terminal transition (missed / rejected / ended / failed) goes through
 * here so the DB write, the socket fan-out and the registry cleanup can never
 * drift apart.
 */
const finalizeCall = async (entry, { status, io = null, event = null, extra = {}, persist = true }) => {
  if (!entry) return null;

  clearAnswerTimeout(entry);
  entry.callStatus = status;
  const now = new Date();

  if (status === 'missed') entry.missedAt = now;
  if (status === 'rejected') entry.rejectedAt = now;
  if (status === 'ended' || status === 'failed' || status === 'cancelled') {
    entry.endedAt = now;
    if (entry.answeredAt) {
      entry.duration = Math.max(
        0,
        Math.round((now.getTime() - entry.answeredAt.getTime()) / 1000),
      );
    }
  }

  if (persist) {
    const update = { callStatus: status };
    if (entry.missedAt) update.missedAt = entry.missedAt;
    if (entry.rejectedAt) update.rejectedAt = entry.rejectedAt;
    if (entry.endedAt) update.endedAt = entry.endedAt;
    if (entry.duration != null) update.duration = entry.duration;
    try {
      await Call.findOneAndUpdate({ _id: entry.callId }, update);
    } catch (err) {
      console.error(`Error persisting call ${entry.callId} as ${status}:`, err.message);
    }
  }

  if (event) {
    emitCallEvent(io, entry, event, {
      ...extra,
      status,
      at: now.toISOString(),
      duration: entry.duration,
    });
  }

  activeCalls.delete(entry.callId);
  return entry;
};

const startAnswerTimeout = (entry, io) => {
  clearAnswerTimeout(entry);
  entry.answerTimeoutTimer = setTimeout(() => {
    if (entry.callStatus !== 'calling' && entry.callStatus !== 'ringing') return;
    finalizeCall(entry, { status: 'missed', io, event: 'call:missed' }).catch((err) =>
      console.error('Error finalizing unanswered call:', err.message),
    );
  }, CALL_ANSWER_TIMEOUT_MS);
};

// routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/users', require('./routes/users'));
app.use('/api/departments', require('./routes/departments'));
app.use('/api/holidays', require('./routes/holidays'));
app.use('/api/saturdays', require('./routes/saturdays'));
app.use('/api/events', require('./routes/events'));
app.use('/api/clients', require('./routes/clients'));
app.use('/api/projects', require('./routes/projects'));
app.use('/api/teams', require('./routes/teams'));
app.use('/api/todos', require('./routes/todos'));
app.use('/api/tickets', require('./routes/tickets'));
app.use('/api/comments', require('./routes/comments'));
app.use('/api/uploads', require('./routes/uploads'));
app.use('/api/breaks', require('./routes/breaks'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/links', require('./routes/links'));
app.use('/api/leaves', require('./routes/leaves'));
app.use('/api/punches', require('./routes/punches'));
app.use('/api/candidates', require('./routes/candidates'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/invoices', require('./routes/invoices'));
app.use('/api/payments', require('./routes/payments'));
app.use('/api/blogs', require('./routes/blogs'));
app.use('/api/expenses', require('./routes/expenses'));
app.use('/api/categories', require('./routes/categories'));
app.use('/api/courses', require('./routes/courses'));
app.use('/api/chats', require('./routes/chats'));
app.use('/api/appraisals', require('./routes/appraisals'));
app.use('/api/onboarding', require('./routes/onboarding'));
app.use('/api/offboarding', require('./routes/offboarding'));
app.use('/api/quiz', require('./routes/quiz'));
app.use('/api/location', require('./routes/location'));
app.use('/api/geofence', require('./routes/geofence'));
app.use('/api/attendance', require('./routes/attendance'));
app.use('/api/attendance-regularization', require('./routes/attendanceRegularization'));
app.use('/api/shifts', require('./routes/shifts'));
app.use('/api/audit-logs', require('./routes/auditLogs'));
app.use('/api/webhooks', require('./routes/webhooks'));

// Liveness/readiness probe. Returns 503 while the database is unreachable so a
// bad MONGO_URI or a missing Atlas allowlist entry is visible from a browser
// instead of showing up as an opaque 502.
app.get('/api/health', (req, res) => {
  const states = { 0: 'disconnected', 1: 'connected', 2: 'connecting', 3: 'disconnecting' };
  const state = mongoose.connection.readyState;
  res.status(state === 1 ? 200 : 503).json({
    ok: state === 1,
    db: states[state] || 'unknown',
    uptime: Math.round(process.uptime()),
  });
});

// example protected route
const authenticate = require('./middleware/auth');
const authorizeRoles = require('./middleware/authorize');

app.get('/api/protected/employee', authenticate, (req, res) => {
  return res.json({ message: 'Hello Employee', user: req.user.email });
});

app.get('/api/protected/admin', authenticate, authorizeRoles('Admin'), (req, res) => {
  return res.json({ message: 'Hello Admin', user: req.user.email });
});

// ---------------------------------------------------------------------------
// Centralised API 404 + error handling.
// Must be registered after every route. Never leaks stack traces or driver
// internals to the client; upload/multer failures become 413/400 instead of 500.
// ---------------------------------------------------------------------------
app.use((req, res, next) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ message: 'Endpoint not found' });
  }
  return next();
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);

  console.error(`[${req.method} ${req.originalUrl}]`, err && err.message);

  // Explicit HTTP errors raised by controllers (validation, conflicts, authz).
  if (err && (err.status || err.statusCode)) {
    return res
      .status(Number(err.status || err.statusCode) || 400)
      .json({ message: err.message || 'Request failed', ...(err.code ? { code: err.code } : {}) });
  }

  if (err && err.name === 'MulterError') {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? 'File is too large'
      : err.message || 'Upload rejected';
    return res.status(status).json({ message });
  }

  if (err && typeof err.message === 'string' && err.message.startsWith('Unsupported file type')) {
    return res.status(400).json({ message: err.message });
  }

  if (err && err.name === 'ValidationError') {
    return res.status(400).json({
      message: 'Validation failed',
      fields: Object.keys(err.errors || {})
    });
  }

  if (err && err.name === 'CastError') {
    return res.status(400).json({ message: 'Invalid identifier' });
  }

  if (err && err.code === 11000) {
    return res.status(409).json({ message: 'Duplicate value' });
  }

  return res.status(500).json({ message: 'Server error' });
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});

// Socket.io authentication: verify the JWT during the handshake. The room a
// socket can receive events on is derived from the token, never from client
// input (previously any client could emit 'join' with another user's id).
io.use(async (socket, next) => {
  try {
    const rawToken = socket.handshake.auth?.token
      || socket.handshake.headers?.authorization
      || '';
    const token = String(rawToken).replace(/^Bearer\s+/i, '');
    if (!token) return next(new Error('Authentication required'));

    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const user = await User.findById(payload.id).select('_id role status');
    if (!user || user.status === 'Deleted') return next(new Error('Authentication failed'));

    socket.user = { id: String(user._id), role: user.role };
    return next();
  } catch (err) {
    return next(new Error('Authentication failed'));
  }
});

// Socket.io connection
//
// Every event below is keyed by the authenticated JWT (`socket.user`). Client
// supplied userId / role values are never trusted. Presence is per socket, so
// one user can have many tabs and devices with independent sections and active
// conversations.
io.on('connection', (socket) => {
  const room = socket.user.id;
  const role = socket.user.role;
  const deviceSessionId = socket.handshake.auth?.deviceSessionId || null;

  socket.join(room);

  // Presence starts with no section so an online-but-idle client is treated as
  // "not viewing a conversation" until it reports its location.
  const wasOnline = isUserOnline(room);
  registerSocket({
    userId: room,
    role,
    socketId: socket.id,
    deviceSessionId,
  });

  // Announce the transition so contacts render online state. Only a genuine
  // offline -> online transition is broadcast; a second tab of an already
  // online user changes nothing for anybody else.
  if (!wasOnline) broadcastPresenceChange(io, room);

  const safePayload = (payload) =>
    payload && typeof payload === 'object' ? payload : {};

  /**
   * Apply presence updates and, if this update brought the user back online
   * (for example a heartbeat arriving after the sweep reaped the session),
   * broadcast the transition so contacts stop showing them as offline.
   */
  const applyPresenceAndBroadcast = (updates) => {
    const onlineBefore = isUserOnline(room);
    const result = updateSocketPresence(room, socket.id, updates);
    if (!onlineBefore && isUserOnline(room)) broadcastPresenceChange(io, room);
    return result;
  };

  const applyPresenceUpdate = (payload = {}) => {
    const data = safePayload(payload);
    const updates = {};
    if (Object.prototype.hasOwnProperty.call(data, 'section')) {
      updates.section = data.section;
    }
    if (Object.prototype.hasOwnProperty.call(data, 'conversationId')) {
      updates.conversationId = data.conversationId;
    }
    if (typeof data.visible === 'boolean') {
      updates.visible = data.visible;
    }
    return applyPresenceAndBroadcast(updates);
  };

  // Generic presence event. Kept under the original `update-presence` name for
  // backwards compatibility and exposed under the documented `user:*` names.
  socket.on('update-presence', applyPresenceUpdate);
  socket.on('user:presence:update', applyPresenceUpdate);

  // Navigation between HRMS sections. The section is free-form (dashboard,
  // attendance, projects, ...) but is always normalised server-side.
  socket.on('user:section:update', (payload = {}) => {
    const data = safePayload(payload);
    const section = typeof data.section === 'string' ? data.section : null;
    applyPresenceAndBroadcast({
      section,
      // A non-chat section can never keep a conversation open.
      conversationId: section === 'chat' ? data.conversationId : null,
      ...(typeof data.visible === 'boolean' ? { visible: data.visible } : {}),
    });
  });

  // The exact conversation currently open. The id is validated as an ObjectId
  // and must not be the user themselves.
  socket.on('chat:conversation:open', (payload = {}) => {
    const data = safePayload(payload);
    const conversationId = normalizeConversationId(data.conversationId);
    if (!conversationId || conversationId === room) return;

    applyPresenceAndBroadcast({
      section: 'chat',
      conversationId,
      visible: true,
    });
  });

  // Closing a conversation only clears the active conversation. The current
  // section is intentionally preserved: when the user navigates from Chat to
  // Dashboard, this cleanup must not overwrite the newer `dashboard` section.
  socket.on('chat:conversation:close', () => {
    applyPresenceAndBroadcast({ conversationId: null });
  });

  // Heartbeats keep a session online. They may also carry visibility so a
  // hidden tab stops counting as "actively viewing" without dropping offline.
  socket.on('user:heartbeat', (payload = {}) => {
    const data = safePayload(payload);
    const updates = {};
    if (typeof data.visible === 'boolean') updates.visible = data.visible;
    applyPresenceAndBroadcast(updates);
    socket.emit('user:heartbeat:ack', { at: Date.now() });
  });

  // Explicit offline notification before logout. The subsequent disconnect is
  // idempotent.
  socket.on('user:presence:offline', () => {
    const { userWentOffline } = removeSocket(room, socket.id);
    if (userWentOffline) broadcastPresenceChange(io, room, 'offline');
  });

  // Legacy clients still emit 'join'; only their own room is accepted.
  socket.on('join', (userId) => {
    if (String(userId) === room) socket.join(room);
  });

  // Admins and SuperAdmins can join the tracking room to receive location updates
  socket.on('tracking:join', () => {
    if (role === 'Admin' || role === 'SuperAdmin') {
      socket.join('tracking-admins');
      console.log(`Admin ${room} joined tracking room`);
    }
  });

  // Employee signals tracking started (e.g. after punch-in). Validated via JWT.
  socket.on('tracking:start', () => {
    if (role === 'Employee') {
      socket.join(`tracking-employee-${room}`);
      // Confirm tracking start back to the client so it can update its UI state
      socket.emit('tracking:start', {
        employeeId: room,
        timestamp: new Date(),
        trackingStatus: 'Active'
      });
      console.log(`Employee ${room} started tracking`);
    }
  });

  // Employee signals tracking stopped (e.g. after punch-out). Validated via JWT.
  socket.on('tracking:stop', () => {
    if (role === 'Employee') {
      socket.leave(`tracking-employee-${room}`);
      socket.emit('tracking:stop', {
        employeeId: room,
        timestamp: new Date(),
        trackingStatus: 'Inactive'
      });
      console.log(`Employee ${room} stopped tracking`);
    }
  });

  // Typing indicators — forwarded to the other participant's room only.
  socket.on('chat:typing:start', (payload = {}) => {
    const data = payload && typeof payload === 'object' ? payload : {};
    const conversationId = normalizeConversationId(data.conversationId);
    if (!conversationId || conversationId === room) return;
    io.to(conversationId).emit('chat:typing', { senderId: room, conversationId });
  });

  socket.on('chat:typing:stop', (payload = {}) => {
    const data = payload && typeof payload === 'object' ? payload : {};
    const conversationId = normalizeConversationId(data.conversationId);
    if (!conversationId || conversationId === room) return;
    io.to(conversationId).emit('chat:typing:stop', { senderId: room, conversationId });
  });

  // Message delivery receipt: recipient confirms the message reached their
  // device. The message is re-read from MongoDB so a client can never confirm
  // delivery of a message it is not part of, or impersonate another reader.
  socket.on('chat:message:delivered', async (payload = {}) => {
    const data = safePayload(payload);
    const messageId = data.messageId;
    if (!messageId || !mongoose.Types.ObjectId.isValid(messageId)) return;

    try {
      const message = await Message.findById(messageId).select('sender receiver');
      if (!message) return;
      if (String(message.receiver) !== room) return; // only the real recipient
      io.to(String(message.sender)).emit('chat:message:delivered', {
        messageId: String(message._id),
        readerId: room,
      });
    } catch (err) {
      console.error('Error confirming message delivery:', err.message);
    }
  });

  // Presence sync: the client sends the userIds it cares about (its chat
  // contacts) and gets one snapshot back for exactly those users. Answering the
  // requester directly (instead of re-broadcasting globally) is what lets a
  // late-joining user render online/offline for contacts that were already
  // online before this tab connected.
  socket.on('chat:presence:sync', (payload = {}) => {
    const data = safePayload(payload);
    const requested = Array.isArray(data.userIds) ? data.userIds.slice(0, 500) : [];
    socket.emit('chat:presence:snapshot', { presences: getPresencePayloads(requested) });
  });

  // --------------------------------------------------------------------------
  // Call signaling (server-authoritative). One active call per user at a time.
  // --------------------------------------------------------------------------

  socket.on('call:initiate', async (payload = {}) => {
    const data = safePayload(payload);
    const receiverId = data.receiverId;
    const callType = normalizeCallType(data.callType);

    if (!allowEvent(socket, 'call:initiate', 5)) {
      return socket.emit('call:error', {
        code: 'rate_limited',
        message: 'Too many call attempts, please wait a moment.',
      });
    }

    if (!receiverId || !mongoose.Types.ObjectId.isValid(receiverId)) {
      return socket.emit('call:error', { code: 'invalid_receiver', message: 'Invalid receiver' });
    }
    if (String(receiverId) === room) {
      return socket.emit('call:error', { code: 'self_call', message: 'You cannot call yourself' });
    }

    const receiver = await User.findById(receiverId).select('_id firstName lastName photo role status');
    if (!receiver || receiver.status === 'Deleted') {
      return socket.emit('call:error', { code: 'user_not_found', message: 'Receiver not found' });
    }

    // One active call per participant at a time.
    if (getActiveCallForUser(room)) {
      return socket.emit('call:error', { code: 'caller_busy', message: 'You are already on a call' });
    }
    if (getActiveCallForUser(receiverId)) {
      return socket.emit('call:error', { code: 'receiver_busy', message: 'Receiver is already on a call' });
    }

    // The receiver must actually be connected: an offline user cannot ring, and
    // failing fast gives the caller an actionable message instead of a call
    // that silently times out 30 seconds later.
    const receiverSockets = getUserSessions(receiverId);
    if (!receiverSockets.length) {
      return socket.emit('call:error', {
        code: 'receiver_offline',
        message: 'User is offline',
      });
    }

    // Call ids are real ObjectIds because they double as the Mongo _id of the
    // persisted call record (a `${a}-${b}-${ts}` string used to fail casting).
    const callId = new mongoose.Types.ObjectId().toString();
    const entry = createCallEntry({
      callId,
      callerId: room,
      receiverId: String(receiverId),
      callType,
      callerSocketId: socket.id,
      receiverSocketIds: receiverSockets.map((session) => session.socketId),
    });

    // Persist the call record immediately so a missed call survives restarts.
    try {
      await Call.create({
        _id: callId,
        callerId: room,
        receiverId,
        callType: entry.callType,
        callStatus: 'calling',
        startedAt: entry.startedAt,
      });
    } catch (err) {
      console.error('Error persisting call record:', err.message);
      activeCalls.delete(callId);
      return socket.emit('call:error', { code: 'server_error', message: 'Could not start call' });
    }

    startAnswerTimeout(entry, io);

    const callerUser = await User.findById(room).select('firstName lastName photo role').lean();
    const callerName = callerUser
      ? `${callerUser.firstName || ''} ${callerUser.lastName || ''}`.trim() || 'A teammate'
      : 'A teammate';

    // ORDER MATTERS: the receiver must be told about the call before the caller
    // receives the call id. Otherwise the caller's SDP offer can be relayed back
    // to a receiver that has not rendered the incoming-call state yet.
    io.to(entry.receiverId).emit(
      'call:incoming',
      callEventPayload(entry, {
        callerName,
        callerPhoto: callerUser?.photo || null,
        // User-type badge on the incoming popup (Employee / HR / Manager / ...).
        callerRole: callerUser?.role || null,
        startedAt: entry.startedAt.toISOString(),
      }),
    );

    socket.emit(
      'call:calling',
      callEventPayload(entry, { receiverName: `${receiver.firstName || ''} ${receiver.lastName || ''}`.trim() }),
    );
  });

  socket.on('call:accept', async (payload = {}) => {
    const data = safePayload(payload);
    const callId = data.callId;
    const entry = getCall(callId);
    if (!entry || String(entry.receiverId) !== room) {
      return socket.emit('call:error', { code: 'invalid_call', message: 'Invalid or unknown call' });
    }
    if (entry.callStatus !== 'calling' && entry.callStatus !== 'ringing') {
      return socket.emit('call:error', { code: 'call_not_active', message: 'Call is no longer active' });
    }

    entry.callStatus = 'connected';
    entry.answeredAt = new Date();
    entry.answeredBySocketId = socket.id;
    clearAnswerTimeout(entry);

    try {
      await Call.findOneAndUpdate(
        { _id: callId },
        { callStatus: 'connected', answeredAt: entry.answeredAt }
      );
    } catch (err) {
      console.error('Error updating call to connected:', err.message);
    }

    // Tell BOTH participants, on every tab, that the call is connected. The
    // tab that pressed Accept dismisses its own ring popup from this event;
    // the other receiver tabs close theirs too.
    emitCallEvent(io, entry, 'call:accept', {
      acceptorId: room,
      answeredAt: entry.answeredAt.toISOString(),
    });
  });

  socket.on('call:reject', async (payload = {}) => {
    const data = safePayload(payload);
    const callId = data.callId;
    const entry = getCall(callId);
    if (!entry) return;

    // Only a participant may reject (receiver) or cancel (caller).
    const isReceiver = String(entry.receiverId) === room;
    const isCaller = String(entry.callerId) === room;
    if (!isReceiver && !isCaller) return;
    if (entry.callStatus !== 'calling' && entry.callStatus !== 'ringing') return;

    // The SAME event carries two different outcomes, decided by who pressed
    // it: the caller hanging up before answer = `cancelled`, the receiver
    // declining = `rejected`. Call history must distinguish the two.
    const finalStatus = isCaller ? 'cancelled' : 'rejected';

    await finalizeCall(entry, {
      status: finalStatus,
      io,
      event: 'call:reject',
      extra: { rejectorId: room, rejectorRole: isCaller ? 'caller' : 'receiver' },
    });
  });

  socket.on('call:end', async (payload = {}) => {
    const data = safePayload(payload);
    const callId = data.callId;
    const entry = getCall(callId);
    if (!entry) return;

    const isParticipant = String(entry.callerId) === room || String(entry.receiverId) === room;
    if (!isParticipant) return;

    await finalizeCall(entry, {
      status: 'ended',
      io,
      event: 'call:end',
      extra: { endedById: room },
    });
  });

  // --------------------------------------------------------------------------
  // WebRTC signaling relay.
  //
  // SDP/ICE is only forwarded between the two participants of a known call,
  // and only in the direction the protocol allows (caller -> offer, receiver
  // -> answer, either -> ICE). Anything else is dropped, so an authenticated
  // user cannot inject media descriptions into somebody else's call by
  // guessing a call id, and oversized payloads cannot be pushed through.
  // --------------------------------------------------------------------------
  const MAX_SDP_BYTES = 256 * 1024;
  const MAX_CANDIDATE_BYTES = 8 * 1024;

  const isValidSdp = (sdp) =>
    !!sdp &&
    typeof sdp === 'object' &&
    (sdp.type === 'offer' || sdp.type === 'answer') &&
    typeof sdp.sdp === 'string' &&
    sdp.sdp.length > 0 &&
    Buffer.byteLength(sdp.sdp, 'utf8') <= MAX_SDP_BYTES;

  // End-of-candidates markers (`candidate: null`) are intentionally not
  // relayed: they carry no information and would only need extra guards on
  // the receiving client.
  const isValidCandidate = (candidate) =>
    typeof candidate === 'object' &&
    candidate !== null &&
    typeof candidate.candidate === 'string' &&
    Buffer.byteLength(candidate.candidate, 'utf8') <= MAX_CANDIDATE_BYTES;

  const relaySignal = ({ event, expectedSender, validate }) => (payload = {}) => {
    const data = safePayload(payload);
    const entry = getCall(data.callId);
    if (!entry) return;

    const isCaller = entry.callerId === room;
    const isReceiver = entry.receiverId === room;
    if (!isCaller && !isReceiver) {
      return socket.emit('call:error', {
        code: 'not_participant',
        message: 'You are not part of this call',
      });
    }
    if (expectedSender && expectedSender !== (isCaller ? 'caller' : 'receiver')) return;
    if (TERMINAL_CALL_STATUSES.includes(entry.callStatus)) return;

    const body = validate(data);
    if (!body) return;

    // Forward to the peer's user room. Tabs that are not part of this call
    // ignore events whose call id they do not recognise.
    const targetRoom = isCaller ? entry.receiverId : entry.callerId;
    io.to(targetRoom).emit(event, { ...body, from: room });
  };

  socket.on(
    'call:offer',
    relaySignal({
      event: 'call:offer',
      expectedSender: 'caller',
      validate: (data) => (isValidSdp(data.sdp) ? { callId: data.callId, sdp: data.sdp } : null),
    }),
  );

  socket.on(
    'call:answer',
    relaySignal({
      event: 'call:answer',
      expectedSender: 'receiver',
      validate: (data) => (isValidSdp(data.sdp) ? { callId: data.callId, sdp: data.sdp } : null),
    }),
  );

  socket.on(
    'call:ice-candidate',
    relaySignal({
      event: 'call:ice-candidate',
      expectedSender: null,
      validate: (data) =>
        isValidCandidate(data.candidate)
          ? { callId: data.callId, candidate: data.candidate }
          : null,
    }),
  );

  // Receiver-side ICE recovery. Only the CALLER may send an offer (enforced
  // above), so when the receiver's media path dies it asks the caller to
  // perform the restart instead. Relayed participant-to-caller ONLY — never
  // broadcast — so a stranger cannot trigger renegotiation in someone else's
  // call, and the caller cannot be spammed (rate limited).
  socket.on('call:ice-restart-request', (payload = {}) => {
    const data = safePayload(payload);
    const entry = getCall(data.callId);
    if (!entry) return;
    if (entry.receiverId !== room) return; // only the receiver may ask
    if (TERMINAL_CALL_STATUSES.includes(entry.callStatus)) return;
    if (!allowEvent(socket, 'call:ice-restart-request', 3)) return;

    io.to(entry.callerId).emit('call:ice-restart-request', {
      callId: entry.callId,
      from: room,
    });
  });

  // A client that just reconnected asks whether its call still exists on the
  // server (the disconnect handler may have ended it while the client was
  // away, and the client missed that event). Answered only to the requester.
  socket.on('call:probe', (payload = {}) => {
    const data = safePayload(payload);
    const entry = getCall(data.callId);
    if (!entry) {
      socket.emit('call:probe:result', { callId: String(data.callId || ''), active: false });
      return;
    }
    const isCaller = entry.callerId === room;
    const isReceiver = entry.receiverId === room;
    if (!isCaller && !isReceiver) return; // not a participant: stay silent
    const active = !TERMINAL_CALL_STATUSES.includes(entry.callStatus);
    socket.emit('call:probe:result', { callId: entry.callId, active });
  });

  socket.on('disconnect', async () => {
    const { userWentOffline } = removeSocket(room, socket.id);
    if (userWentOffline) broadcastPresenceChange(io, room, 'offline');

    // Call cleanup — keyed on the SPECIFIC sockets that take part in a call,
    // never on the user id. Closing an unrelated second tab must not kill an
    // active call, while every remaining tab of both participants still gets
    // told when the call ends.
    for (const entry of Array.from(activeCalls.values())) {
      const isCallerSocket = entry.callerSocketId === socket.id;
      const isReceiverSocket = entry.receiverSocketIds.includes(socket.id);
      if (!isCallerSocket && !isReceiverSocket) continue;

      if (isCallerSocket) entry.callerSocketId = null;
      entry.receiverSocketIds = entry.receiverSocketIds.filter((sid) => sid !== socket.id);

      const isRinging = entry.callStatus === 'calling' || entry.callStatus === 'ringing';
      const isConnected = entry.callStatus === 'connected';

      try {
        if (isCallerSocket && (isRinging || isConnected)) {
          // Caller hung up, closed the tab or refreshed: end it for everyone.
          await finalizeCall(entry, {
            status: 'ended',
            io,
            event: 'call:end',
            extra: { endedById: room, reason: 'disconnect' },
          });
        } else if (
          isReceiverSocket &&
          isConnected &&
          entry.answeredBySocketId === socket.id
        ) {
          // The device that answered dropped mid-call.
          await finalizeCall(entry, {
            status: 'failed',
            io,
            event: 'call:end',
            extra: { endedById: room, reason: 'disconnect' },
          });
        } else if (isReceiverSocket && isRinging && entry.receiverSocketIds.length === 0) {
          // The last ringing tab of the receiver went away before answering.
          await finalizeCall(entry, {
            status: 'missed',
            io,
            event: 'call:missed',
            extra: { reason: 'disconnect' },
          });
        }
      } catch (err) {
        console.error('Error cleaning up call after disconnect:', err.message);
      }
    }
  });
});

// Reap sockets that stopped heartbeating (e.g. a laptop that went to sleep
// without a clean disconnect). Runs often enough that stale "viewing" state can
// never suppress notifications indefinitely.
const presenceSweep = setInterval(() => {
  const wentOffline = sweepStaleSessions();
  for (const userId of wentOffline) {
    broadcastPresenceChange(io, userId, 'offline');
  }
}, 30 * 1000);
if (typeof presenceSweep.unref === 'function') presenceSweep.unref();

// Make io accessible to routes
app.set('io', io);

// ---------------------------------------------------------------------------
// Tracking background maintenance
// ---------------------------------------------------------------------------
// Seed the "latest location" collection from pre-existing history once the
// database is reachable (one-time per process, idempotent).
mongoose.connection.once('open', () => {
  trackingService
    .backfillLatestLocations()
    .catch((err) => console.error('Location backfill error:', err.message));
});

// Periodic: demote stale employees, close idle sessions, flush history.
trackingService.startSweeper(app, 30000);

// Cron job for automatic punch-out at midnight
cron.schedule('0 0 * * *', async () => {
  console.log('Running midnight auto-punch-out job');

  try {
    const now = new Date();
    const today = now.toISOString().split('T')[0]; // YYYY-MM-DD
    const midnight = new Date(today + 'T00:00:00.000Z'); // Midnight UTC

    // Find all employees still punched in
    const punchedInEmployees = await PunchTime.find({ punchOutTime: null });

    for (const punch of punchedInEmployees) {
      // Auto punch out at midnight
      punch.punchOutTime = midnight;
      punch.totalDuration = midnight.getTime() - punch.punchInTime.getTime();
      await punch.save();

      // Check if report already exists for today
      const existingReport = await Report.findOne({ employee: punch.employee, date: today });
      if (!existingReport) {
        // Create automatic report
        const startTime = punch.punchInTime.toTimeString().slice(0, 5); // HH:MM
        const endTime = midnight.toTimeString().slice(0, 5); // HH:MM (00:00)

        const newReport = new Report({
          employee: punch.employee,
          description: "Your punch-out for today has been automatically recorded by the system due to the absence of a manual punch-out. Please ensure to manually punch out at the end of your day to maintain accurate attendance records.",
          startTime: startTime,
          breakDuration: 0,
          endTime: endTime,
          workingHours: '07:00',
          totalHours: '07:00',
          date: today,
          note: "Automatic punch-out at midnight due to missing manual punch-out"
        });

        await newReport.save();

        // Emit socket event for real-time updates
        const populatedReport = await Report.findById(newReport._id).populate({ path: 'employee', select: 'firstName lastName email photo', match: { status: 'Active' } });
        io.emit('reportCreated', populatedReport);
      }

      // Emit punch-out event
      const user = await User.findById(punch.employee);
      io.emit('punch-out', { employee: user, punchTime: punch });
    }

    // Close any attendance sessions left open from previous days so the
    // attendance module never keeps a dangling "punched-in" record overnight.
    const openAttendance = await Attendance.find({ status: 'punched-in' });
    for (const record of openAttendance) {
      const punchIn = new Date(record.punchInTime);
      if (punchIn >= now) continue;
      const dayEnd = new Date(record.date || punchIn);
      dayEnd.setHours(23, 59, 59, 999);
      const outTime = dayEnd < now ? dayEnd : now;
      record.punchOutTime = outTime;
      record.totalWorkingMinutes = Math.max(
        0,
        Math.round((outTime.getTime() - punchIn.getTime()) / 60000)
      );
      record.status = 'punched-out';
      record.autoPunchOut = true;
      await record.save();
    }

    // Close the matching attendance *tracking* sessions so login-based
    // tracking (still open for anyone not logged out) is the only one left
    // after midnight.
    await TrackingSession.updateMany(
      { source: 'attendance', status: 'active' },
      { $set: { status: 'stopped', endedAt: now, stopReason: 'server-idle' } }
    );

    // Persist any buffered history points before the day rolls over.
    await trackingService.flushHistoryNow();

    console.log(`Auto-punched out ${punchedInEmployees.length} employees`);
  } catch (error) {
    console.error('Error in midnight auto-punch-out job:', error);
  }
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));

// Flush buffered location history on shutdown so the last few fixes are not
// lost when the process restarts (Render deploys, Ctrl-C, crash drills).
let shuttingDown = false;
const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, flushing location history...`);
  try {
    await trackingService.flushHistoryNow();
  } catch (err) {
    console.error('Shutdown history flush failed:', err.message);
  }
  // Exit explicitly: the unref'd timers and open sockets otherwise keep the
  // process alive after the server has stopped accepting connections.
  process.exit(0);
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
