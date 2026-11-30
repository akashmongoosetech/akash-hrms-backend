require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs');
const http = require('http');
const jwt = require('jsonwebtoken');
const socketIo = require('socket.io');
const webpush = require('web-push');
const cron = require('node-cron');
const connectDB = require('./config/db');
const PunchTime = require('./models/PunchTime');
const Report = require('./models/Report');
const User = require('./models/User');
const Attendance = require('./models/Attendance');
const {
  registerSocket,
  updateSocketPresence,
  heartbeat: recordHeartbeat,
  removeSocket,
  sweepStaleSessions,
  normalizeConversationId,
} = require('./services/chatPresence');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: ["http://localhost:5173", "https://hrms.sosapient.in", "https://akash-hrms-frontend.onrender.com", "https://hrms.akashraikwar.in"], // Frontend URLs for development and production
    methods: ["GET", "POST"],
    credentials: true
  }
});

app.use(cors({
  origin: ["http://localhost:5173", "https://hrms.sosapient.in", "https://akash-hrms-frontend.onrender.com", "https://hrms.akashraikwar.in"],
  credentials: true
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

// Configure web-push
webpush.setVapidDetails(
  'mailto:akash.profilics@gmail.com',
  process.env.VAPID_PUBLIC_KEY || 'BHWnf-U3zH5IQarMbSyy1KkDdYFOCcpydYupXT6D06jJArvG5oaeKitn27z7NdlDaOHQu2lqPg4MjYwjX2AKHR0',
  process.env.VAPID_PRIVATE_KEY || 'kEzndMzhvGF7-qIjFkiNYJEO6QyEUqfK92LgSsJNUdc'
);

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
      .json({ message: err.message || 'Request failed' });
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
  registerSocket({
    userId: room,
    role,
    socketId: socket.id,
    deviceSessionId,
  });

  const safePayload = (payload) =>
    payload && typeof payload === 'object' ? payload : {};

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
    return updateSocketPresence(room, socket.id, updates);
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
    updateSocketPresence(room, socket.id, {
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

    updateSocketPresence(room, socket.id, {
      section: 'chat',
      conversationId,
      visible: true,
    });
  });

  // Closing a conversation only clears the active conversation. The current
  // section is intentionally preserved: when the user navigates from Chat to
  // Dashboard, this cleanup must not overwrite the newer `dashboard` section.
  socket.on('chat:conversation:close', () => {
    updateSocketPresence(room, socket.id, { conversationId: null });
  });

  // Heartbeats keep a session online. They may also carry visibility so a
  // hidden tab stops counting as "actively viewing" without dropping offline.
  socket.on('user:heartbeat', (payload = {}) => {
    const data = safePayload(payload);
    const updates = {};
    if (typeof data.visible === 'boolean') updates.visible = data.visible;
    recordHeartbeat(room, socket.id, updates);
    socket.emit('user:heartbeat:ack', { at: Date.now() });
  });

  // Explicit offline notification before logout. The subsequent disconnect is
  // idempotent.
  socket.on('user:presence:offline', () => {
    removeSocket(room, socket.id);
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

  socket.on('disconnect', () => {
    removeSocket(room, socket.id);
  });
});

// Reap sockets that stopped heartbeating (e.g. a laptop that went to sleep
// without a clean disconnect). Runs often enough that stale "viewing" state can
// never suppress notifications indefinitely.
const presenceSweep = setInterval(() => {
  sweepStaleSessions();
}, 30 * 1000);
if (typeof presenceSweep.unref === 'function') presenceSweep.unref();

// Make io accessible to routes
app.set('io', io);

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

    console.log(`Auto-punched out ${punchedInEmployees.length} employees`);
  } catch (error) {
    console.error('Error in midnight auto-punch-out job:', error);
  }
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
