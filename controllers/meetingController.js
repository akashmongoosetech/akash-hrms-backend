const mongoose = require('mongoose');
const crypto = require('crypto');
const Meeting = require('../models/Meeting');
const MeetingParticipant = require('../models/MeetingParticipant');
const MeetingMessage = require('../models/MeetingMessage');
const MeetingActivity = require('../models/MeetingActivity');
const User = require('../models/User');

// Clients address meetings either by Mongo _id or by the human code
// (XXXX-XXXX-XXXX shown in the join link). Every handler must accept both.
const resolveMeeting = async (idOrCode) => {
  if (!idOrCode) return null;
  if (mongoose.Types.ObjectId.isValid(String(idOrCode)) && /^[a-fA-F0-9]{24}$/.test(String(idOrCode))) {
    const byId = await Meeting.findById(idOrCode);
    if (byId) return byId;
  }
  return Meeting.findOne({ meetingId: String(idOrCode).toUpperCase() });
};

const buildJoinUrl = (meeting) => {
  const base = process.env.FRONTEND_URL || 'http://localhost:5173';
  return `${base}/meeting/join/${meeting.meetingId}`;
};

// Meeting sockets live on the '/meeting' namespace; emitting on the root
// namespace (io.to) never reaches them.
const emitToMeeting = (req, meetingDocId, event, payload) => {
  const io = req.app.get('io');
  if (io) io.of('/meeting').to(`meeting:${meetingDocId}`).emit(event, payload);
};

const participantIsHostOrCohost = (meeting, userId) => {
  if (!userId) return false;
  if (meeting.hostId.toString() === userId.toString()) return true;
  return (meeting.coHosts || []).some(id => id.toString() === userId.toString());
};

const sanitizeInviteeIds = async (ids, hostId) => {
  if (!Array.isArray(ids)) return [];
  const valid = [...new Set(ids.filter(id => mongoose.Types.ObjectId.isValid(String(id))))];
  if (!valid.length) return [];
  const found = await User.find({ _id: { $in: valid }, status: { $ne: 'Deleted' } }).select('_id').lean();
  return found.map(u => u._id).filter(id => id.toString() !== hostId.toString());
};

const createMeeting = async (req, res) => {
  try {
    const {
      title,
      description,
      meetingType = 'instant',
      scheduledAt,
      duration = 60,
      timeZone = 'UTC',
      settings = {},
      participantIds,
      invitedUsers: invitedUsersInput,
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ message: 'Meeting title is required' });
    }

    const meetingId = Meeting.generateMeetingId();
    const accessToken = Meeting.generateAccessToken();
    const accessTokenHash = Meeting.hashToken(accessToken);

    const meetingSettings = {
      allowGuests: settings.allowGuests ?? true,
      waitingRoom: settings.waitingRoom ?? true,
      allowChat: settings.allowChat ?? true,
      allowScreenShare: settings.allowScreenShare ?? true,
      allowSelfUnmute: settings.allowSelfUnmute ?? false,
      allowCameraPublish: settings.allowCameraPublish ?? true,
      lockMeeting: settings.lockMeeting ?? false,
      joinBeforeHost: settings.joinBeforeHost ?? true,
      muteOnEntry: settings.muteOnEntry ?? true,
      videoOnEntry: settings.videoOnEntry ?? false,
      recordingEnabled: settings.recordingEnabled ?? false,
      maxParticipants: settings.maxParticipants ?? 100,
    };

    const invitedUsers = await sanitizeInviteeIds(participantIds || invitedUsersInput, req.user._id);

    const meetingPasswordHash = req.body.meetingPassword && String(req.body.meetingPassword).trim()
      ? Meeting.hashToken(String(req.body.meetingPassword))
      : undefined;

    const meeting = new Meeting({
      meetingId,
      accessTokenHash,
      meetingPasswordHash,
      invitedUsers,
      title: title.trim(),
      description: description?.trim() || '',
      meetingType,
      hostId: req.user._id,
      scheduledAt: scheduledAt ? new Date(scheduledAt) : null,
      duration: meetingType === 'scheduled' ? duration * 60 : 0,
      timeZone,
      settings: meetingSettings,
      status: meetingType === 'instant' ? 'waiting' : 'scheduled',
    });

    await meeting.save();

    const hostParticipantToken = MeetingParticipant.generateParticipantToken();
    const hostParticipant = new MeetingParticipant({
      meetingId: meeting._id,
      userId: req.user._id,
      participantType: 'host',
      participantTokenHash: MeetingParticipant.hashToken(hostParticipantToken),
      joinedAt: meetingType === 'instant' ? new Date() : null,
      microphoneState: !meetingSettings.muteOnEntry,
      cameraState: meetingSettings.videoOnEntry,
      connectionState: meetingType === 'instant' ? 'connected' : 'connecting',
      settings: {
        canSendChat: true,
        canShareScreen: true,
        canUnmuteSelf: true,
        canPublishCamera: true,
        canInviteOthers: true,
      },
    });
    await hostParticipant.save();

    if (invitedUsers.length) {
      try {
        const { sendMeetingInvitationEmail } = require('../services/email/emailService');
        const invitees = await User.find({ _id: { $in: invitedUsers } }).select('firstName lastName email').lean();
        const when = meeting.scheduledAt ? new Date(meeting.scheduledAt) : null;
        for (const invitee of invitees) {
          if (!invitee.email) continue;
          sendMeetingInvitationEmail(invitee, {
            meetingTitle: meeting.title,
            meetingId: meeting.meetingId,
            description: meeting.description,
            meetingDate: when ? when.toLocaleDateString() : 'Instant meeting',
            meetingTime: when ? when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '',
            duration: meeting.duration ? `${Math.round(meeting.duration / 60)} minutes` : '',
            location: 'Video meeting',
            meetingLink: meeting.joinUrl,
            organizerName: `${req.user.firstName} ${req.user.lastName}`,
          }).catch(err => console.error('Meeting invitation email failed:', err.message));
        }
      } catch (err) {
        console.error('Meeting invitation emails failed:', err.message);
      }
    }

    await MeetingActivity.logActivity({
      meetingId: meeting._id,
      actorId: hostParticipant._id,
      actorName: `${req.user.firstName} ${req.user.lastName}`,
      actorType: 'host',
      action: 'meeting_created',
      metadata: { meetingType, scheduledAt, duration },
      ipAddress: req.ip,
      userAgent: req.get('User-Agent'),
    });

    const io = req.app.get('io');
    if (io) {
      io.to(String(req.user._id)).emit('meeting:created', {
        meetingId: meeting.meetingId,
        title: meeting.title,
        joinUrl: meeting.joinUrl,
      });
    }

    res.status(201).json({
      message: 'Meeting created successfully',
      meeting: {
        _id: meeting._id,
        meetingId: meeting.meetingId,
        title: meeting.title,
        description: meeting.description,
        meetingType: meeting.meetingType,
        scheduledAt: meeting.scheduledAt,
        duration: meeting.duration,
        timeZone: meeting.timeZone,
        status: meeting.status,
        settings: meeting.settings,
        joinUrl: meeting.joinUrl,
        accessToken,
        invitedUsers,
        hostParticipantId: hostParticipant._id,
        participantToken: hostParticipantToken,
        createdAt: meeting.createdAt,
      },
    });
  } catch (error) {
    console.error('Error creating meeting:', error);
    if (error.code === 11000) {
      return res.status(409).json({ message: 'Meeting ID collision, please try again' });
    }
    res.status(500).json({ message: 'Server error' });
  }
};

const getMeetings = async (req, res) => {
  try {
    const { status, type, page = 1, limit = 20, search, scope } = req.query;
    const userId = req.user._id;

    let scopeQuery;
    if (scope === 'created') {
      scopeQuery = { hostId: userId };
    } else if (scope === 'invited') {
      scopeQuery = { invitedUsers: userId, hostId: { $ne: userId } };
    } else if (scope === 'joined') {
      const joinedIds = await MeetingParticipant.distinct('meetingId', { userId });
      scopeQuery = { _id: { $in: joinedIds } };
    } else {
      scopeQuery = {
        $or: [
          { hostId: userId },
          { coHosts: userId },
          { invitedUsers: userId },
        ],
      };
    }

    const query = { ...scopeQuery };

    if (status) query.status = status;
    if (type) query.meetingType = type;
    if (search && search.trim()) {
      const rx = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$and = [{ $or: [{ title: rx }, { description: rx }, { meetingId: rx }] }];
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [meetings, total] = await Promise.all([
      Meeting.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .populate('hostId', 'firstName lastName email photo')
        .lean(),
      Meeting.countDocuments(query),
    ]);

    const meetingIds = meetings.map(m => m._id);
    const participantCounts = await MeetingParticipant.aggregate([
      { $match: { meetingId: { $in: meetingIds } } },
      { $group: { _id: '$meetingId', count: { $sum: 1 } } },
    ]);
    const countMap = new Map(participantCounts.map(p => [String(p._id), p.count]));

    const [upcomingCount, ongoingCount, previousCount] = await Promise.all([
      Meeting.countDocuments({ ...scopeQuery, status: { $in: ['scheduled', 'waiting'] } }),
      Meeting.countDocuments({ ...scopeQuery, status: 'live' }),
      Meeting.countDocuments({ ...scopeQuery, status: { $in: ['ended', 'cancelled', 'expired'] } }),
    ]);

    res.json({
      meetings: meetings.map(m => ({
        ...m,
        joinUrl: buildJoinUrl(m),
        isHost: m.hostId?._id?.toString() === userId.toString(),
        isCohost: (m.coHosts || []).some(id => id.toString() === userId.toString()),
        isInvited: (m.invitedUsers || []).some(id => id.toString() === userId.toString()),
        participantCount: countMap.get(String(m._id)) || 0,
        hostName: m.hostId ? `${m.hostId.firstName} ${m.hostId.lastName}` : 'Unknown',
        hostPhoto: m.hostId?.photo || null,
      })),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit)),
      },
      summary: {
        upcoming: upcomingCount,
        ongoing: ongoingCount,
        previous: previousCount,
      },
    });
  } catch (error) {
    console.error('Error fetching meetings:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const getMeetingById = async (req, res) => {
  try {
    const { meetingId } = req.params;
    let meeting;

    if (mongoose.Types.ObjectId.isValid(meetingId)) {
      meeting = await Meeting.findById(meetingId).populate('hostId', 'firstName lastName email photo').lean();
    } else {
      meeting = await Meeting.findOne({ meetingId: meetingId.toUpperCase() }).populate('hostId', 'firstName lastName email photo').lean();
    }

    if (!meeting) {
      return res.status(404).json({ message: 'Meeting not found' });
    }

    const hostIdValue = meeting.hostId?._id || meeting.hostId;
    const isHost = hostIdValue?.toString() === req.user._id.toString();
    const isCohost = (meeting.coHosts || []).some(id => id.toString() === req.user._id.toString());
    const isInvited = (meeting.invitedUsers || []).some(id => id.toString() === req.user._id.toString());

    if (!isHost && !isCohost && !isInvited && meeting.status === 'scheduled') {
      return res.status(403).json({ message: 'Not authorized to view this meeting' });
    }

    const participants = await MeetingParticipant.find({ meetingId: meeting._id })
      .populate('userId', 'firstName lastName email photo')
      .lean();

    res.json({
      meeting: {
        ...meeting,
        joinUrl: buildJoinUrl(meeting),
        invitedUserIds: (meeting.invitedUsers || []).map(id => id.toString()),
        hostName: meeting.hostId ? `${meeting.hostId.firstName} ${meeting.hostId.lastName}` : 'Unknown',
        hostPhoto: meeting.hostId?.photo || null,
        participantCount: participants.length,
        isHost,
        isCohost,
        isInvited,
        participants: participants.map(p => ({
          _id: p._id,
          userId: p.userId,
          guestName: p.guestName,
          participantType: p.participantType,
          joinedAt: p.joinedAt,
          leftAt: p.leftAt,
          microphoneState: p.microphoneState,
          cameraState: p.cameraState,
          screenShareState: p.screenShareState,
          connectionState: p.connectionState,
          displayName: p.userId ? `${p.userId.firstName} ${p.userId.lastName}` : p.guestName,
          photo: p.userId?.photo || null,
        })),
      },
    });
  } catch (error) {
    console.error('Error fetching meeting:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

// Public, minimal meeting summary used by the join page so guests (no HRMS
// login) and logged-in users can preview a meeting from its link without
// receiving private fields (participant list, access token hash, ...).
const getPublicMeeting = async (req, res) => {
  try {
    const meeting = await Meeting.findOne({ meetingId: String(req.params.meetingId).toUpperCase() })
      .populate('hostId', 'firstName lastName photo')
      .select('+meetingPasswordHash')
      .lean();
    if (!meeting) {
      return res.status(404).json({ message: 'Meeting not found. Please check the meeting link.' });
    }

    const participantCount = await MeetingParticipant.countDocuments({
      meetingId: meeting._id,
      joinedAt: { $ne: null },
      leftAt: null,
    });

    const unavailable = ['ended', 'cancelled', 'expired'].includes(meeting.status);

    // Join decisions depend on live status/lock state: never serve this
    // summary from a browser cache (avoids stale 304 responses).
    res.set('Cache-Control', 'no-store');
    res.json({
      meeting: {
        _id: meeting._id,
        meetingId: meeting.meetingId,
        title: meeting.title,
        description: meeting.description,
        meetingType: meeting.meetingType,
        scheduledAt: meeting.scheduledAt,
        duration: meeting.duration,
        status: meeting.status,
        joinUrl: buildJoinUrl(meeting),
        hostName: meeting.hostId ? `${meeting.hostId.firstName} ${meeting.hostId.lastName}` : 'Unknown',
        hostPhoto: meeting.hostId?.photo || null,
        participantCount,
        unavailable,
        passwordRequired: !!meeting.meetingPasswordHash,
        isHostOrCohost: !!(
          req.user &&
          ((meeting.hostId?._id || meeting.hostId)?.toString() === req.user._id.toString() ||
            (meeting.coHosts || []).some(id => id.toString() === req.user._id.toString()))
        ),
        settings: {
          allowGuests: meeting.settings?.allowGuests ?? true,
          waitingRoom: meeting.settings?.waitingRoom ?? true,
          allowChat: meeting.settings?.allowChat ?? true,
          allowScreenShare: meeting.settings?.allowScreenShare ?? true,
          lockMeeting: meeting.settings?.lockMeeting ?? false,
          joinBeforeHost: meeting.settings?.joinBeforeHost ?? true,
          muteOnEntry: meeting.settings?.muteOnEntry ?? true,
          videoOnEntry: meeting.settings?.videoOnEntry ?? false,
        },
      },
    });
  } catch (error) {
    console.error('Error fetching public meeting:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const updateMeeting = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const isHost = meeting.hostId.toString() === req.user._id.toString();
    if (!isHost) return res.status(403).json({ message: 'Only the host can update the meeting' });

    if (['live', 'ended', 'cancelled'].includes(meeting.status)) {
      return res.status(400).json({ message: 'Cannot update a meeting that has started or ended' });
    }

    const allowedUpdates = [
      'title', 'description', 'scheduledAt', 'duration', 'timeZone', 'settings'
    ];

    allowedUpdates.forEach(field => {
      if (req.body[field] !== undefined) {
        if (field === 'settings') {
          meeting.settings = { ...meeting.settings.toObject(), ...req.body.settings };
        } else if (field === 'duration') {
          // Callers send planned duration in minutes (matches createMeeting).
          meeting.duration = meeting.meetingType === 'scheduled' ? Number(req.body.duration) * 60 : Number(req.body.duration);
        } else {
          meeting[field] = req.body[field];
        }
      }
    });

    if (req.body.participantIds !== undefined || req.body.invitedUsers !== undefined) {
      meeting.invitedUsers = await sanitizeInviteeIds(req.body.participantIds || req.body.invitedUsers, req.user._id);
    }

    if (req.body.meetingPassword && String(req.body.meetingPassword).trim()) {
      meeting.meetingPasswordHash = Meeting.hashToken(String(req.body.meetingPassword));
    }

    await meeting.save();

    await MeetingActivity.logActivity({
      meetingId: meeting._id,
      actorId: req.user._id,
      actorName: `${req.user.firstName} ${req.user.lastName}`,
      actorType: 'host',
      action: 'settings_changed',
      metadata: { updatedFields: Object.keys(req.body) },
      ipAddress: req.ip,
      userAgent: req.get('User-Agent'),
    });

    const io = req.app.get('io');
    if (io) {
      io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:settings:updated', {
        settings: meeting.settings,
      });
    }

    res.json({ message: 'Meeting updated successfully', meeting });
  } catch (error) {
    console.error('Error updating meeting:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const deleteMeeting = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const isHost = meeting.hostId.toString() === req.user._id.toString();
    if (!isHost) return res.status(403).json({ message: 'Only the host can delete the meeting' });

    if (meeting.status === 'live') {
      return res.status(400).json({ message: 'Cannot delete an ongoing meeting. End it first.' });
    }

    meeting.status = 'cancelled';
    await meeting.save();

    // Keep participants/messages/activity: the meeting history and attendance
    // features depend on them. Soft-cancel only.

    const io = req.app.get('io');
    if (io) {
      io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:ended', { reason: 'cancelled' });
    }

    res.json({ message: 'Meeting cancelled successfully' });
  } catch (error) {
    console.error('Error deleting meeting:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const joinMeeting = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { name, isGuest = false, accessToken, micEnabled, cameraEnabled } = req.body;
    // Lobby toggles are the user's explicit choice and win over entry
    // defaults (muteOnEntry/videoOnEntry) when provided.
    const desiredMic = typeof micEnabled === 'boolean' ? micEnabled : undefined;
    const desiredCamera = typeof cameraEnabled === 'boolean' ? cameraEnabled : undefined;

    const meeting = await resolveMeeting(meetingId);

    if (!meeting) {
      return res.status(404).json({ message: 'Meeting not found' });
    }

    if (meeting.status === 'cancelled' || meeting.status === 'expired') {
      return res.status(400).json({ message: 'This meeting is no longer available' });
    }

    if (meeting.status === 'ended') {
      return res.status(400).json({ message: 'This meeting has ended' });
    }

    // Locked meetings refuse new joins — except the host/co-host, who must
    // always be able to enter (e.g. to unlock it from inside the room).
    if (meeting.settings.lockMeeting && !(req.user && participantIsHostOrCohost(meeting, req.user._id))) {
      return res.status(403).json({ message: 'This meeting is locked by the host' });
    }

    const requesterIsHostOrCohost = !!(req.user && participantIsHostOrCohost(meeting, req.user._id));

    if (!requesterIsHostOrCohost) {
      const pwDoc = await Meeting.findById(meeting._id).select('+meetingPasswordHash').lean();
      if (pwDoc?.meetingPasswordHash) {
        const candidate = Meeting.hashToken(String(req.body.meetingPassword || ''));
        const a = Buffer.from(candidate, 'hex');
        const b = Buffer.from(pwDoc.meetingPasswordHash, 'hex');
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          return res.status(401).json({ message: 'Incorrect meeting password' });
        }
      }
    }

    if (meeting.status === 'scheduled' && !meeting.settings.joinBeforeHost && !requesterIsHostOrCohost) {
      return res.status(403).json({ message: 'The host has not started this meeting yet' });
    }

    let participant;
    let participantToken;

    if (isGuest) {
      if (!meeting.settings.allowGuests) {
        return res.status(403).json({ message: 'Guest access is not allowed for this meeting' });
      }
      if (!name || !name.trim()) {
        return res.status(400).json({ message: 'Display name is required for guests' });
      }

      const existingGuest = await MeetingParticipant.findOne({
        meetingId: meeting._id,
        userId: null,
        guestName: name.trim(),
      }).select('+participantTokenHash');
      // Same-name rejoin (e.g. browser refresh while waiting) revives the
      // existing record with a rotated token instead of 409 — a refresh must
      // never strand the participant, and reusing one record prevents
      // duplicate admission requests. Guest identity is name-based, so the
      // newest session for a name wins.

      participantToken = MeetingParticipant.generateParticipantToken();
      // Revive a previously-left guest record instead of inserting a second
      // one (the unique guest index ignores leftAt, so a fresh insert 500s).
      participant = existingGuest || new MeetingParticipant({
        meetingId: meeting._id,
        userId: null,
        guestName: name.trim(),
      });
      participant.participantType = 'guest';
      participant.participantTokenHash = MeetingParticipant.hashToken(participantToken);
      participant.microphoneState = desiredMic !== undefined ? desiredMic : !meeting.settings.muteOnEntry;
      participant.cameraState = desiredCamera !== undefined ? desiredCamera : meeting.settings.videoOnEntry;
      participant.screenShareState = false;
      participant.connectionState = 'connecting';
      participant.leftAt = null;
      participant.leaveReason = null;
      participant.duration = 0;
      participant.joinedAt = null;
      participant.settings = {
        canSendChat: meeting.settings.allowChat,
        canShareScreen: meeting.settings.allowScreenShare,
        canUnmuteSelf: meeting.settings.allowSelfUnmute,
        canPublishCamera: meeting.settings.allowCameraPublish,
        canInviteOthers: false,
      };
      participant.ipAddress = req.ip;
      participant.userAgent = req.get('User-Agent');
    } else {
      if (!req.user) {
        return res.status(401).json({ message: 'Authentication required' });
      }

      // Authenticated HRMS users join with their login (attached by
      // optionalAuth). The legacy per-meeting accessToken is accepted for
      // compatibility but no longer required: it was never part of the join
      // URL, so requiring it made employee join impossible.
      void accessToken;

      const existingParticipant = await MeetingParticipant.findOne({
        meetingId: meeting._id,
        userId: req.user._id,
      }).select('+participantTokenHash');

      if (existingParticipant) {
        participantToken = MeetingParticipant.generateParticipantToken();
        existingParticipant.participantTokenHash = MeetingParticipant.hashToken(participantToken);
        existingParticipant.connectionState = 'connecting';
        // Refresh role + entry media states on rejoin: the record created at
        // meeting-creation time may carry stale defaults (e.g. host created
        // with cameraState=false), which would otherwise prevent the host's
        // camera/mic from ever starting.
        if (meeting.hostId.toString() === req.user._id.toString()) {
          existingParticipant.participantType = 'host';
        } else if (meeting.coHosts.some(id => id.toString() === req.user._id.toString())) {
          existingParticipant.participantType = 'cohost';
        }
        existingParticipant.microphoneState = desiredMic !== undefined ? desiredMic : existingParticipant.participantType === 'host' ? true : !meeting.settings.muteOnEntry;
        if (desiredMic === true) existingParticipant.settings.canUnmuteSelf = true;
        existingParticipant.cameraState = desiredCamera !== undefined ? desiredCamera : existingParticipant.participantType === 'host' ? true : meeting.settings.videoOnEntry;
        existingParticipant.ipAddress = req.ip;
        existingParticipant.userAgent = req.get('User-Agent');
        if (existingParticipant.leftAt) {
          existingParticipant.leftAt = null;
          existingParticipant.leaveReason = null;
          existingParticipant.duration = 0;
          existingParticipant.joinedAt = null;
          existingParticipant.screenShareState = false;
        }
        participant = existingParticipant;
      } else {
        let participantType = 'participant';
        if (meeting.hostId.toString() === req.user._id.toString()) {
          participantType = 'host';
        } else if (meeting.coHosts.some(id => id.toString() === req.user._id.toString())) {
          participantType = 'cohost';
        }

        participantToken = MeetingParticipant.generateParticipantToken();
        participant = new MeetingParticipant({
          meetingId: meeting._id,
          userId: req.user._id,
          participantType,
          participantTokenHash: MeetingParticipant.hashToken(participantToken),
          microphoneState: desiredMic !== undefined ? desiredMic : participantType === 'host' ? true : !meeting.settings.muteOnEntry,
          cameraState: desiredCamera !== undefined ? desiredCamera : participantType === 'host' ? true : meeting.settings.videoOnEntry,
          connectionState: meeting.settings.waitingRoom ? 'connecting' : 'connected',
          settings: {
            canSendChat: meeting.settings.allowChat,
            canShareScreen: meeting.settings.allowScreenShare,
            canUnmuteSelf: desiredMic === true ? true : meeting.settings.allowSelfUnmute,
            canPublishCamera: meeting.settings.allowCameraPublish,
            canInviteOthers: ['host', 'cohost'].includes(participantType),
          },
          ipAddress: req.ip,
          userAgent: req.get('User-Agent'),
        });

      }
    }

    // Hosts/co-hosts never wait for their own admission.
    const isWaiting = meeting.settings.waitingRoom && !['host', 'cohost'].includes(participant.participantType);

    if (participant.isNew && meeting.settings.maxParticipants) {
      const activeCount = await MeetingParticipant.countDocuments({ meetingId: meeting._id, leftAt: null });
      if (activeCount >= meeting.settings.maxParticipants) {
        return res.status(403).json({ message: 'This meeting is full' });
      }
    }

    participant.raisedHand = false;
    participant.joinedAt = isWaiting ? null : (participant.joinedAt || new Date());
    participant.connectionState = isWaiting ? 'connecting' : 'connected';

    await participant.save();

    // The host joining starts the meeting (scheduled/waiting -> live).
    if (participant.participantType === 'host' && ['scheduled', 'waiting'].includes(meeting.status)) {
      meeting.status = 'live';
      if (!meeting.startedAt) meeting.startedAt = new Date();
      await meeting.save();
      emitToMeeting(req, meeting._id, 'meeting:started', { startedAt: meeting.startedAt });
    }

    await MeetingActivity.logActivity({
      meetingId: meeting._id,
      actorId: participant._id,
      actorName: participant.userId && req.user ? `${req.user.firstName} ${req.user.lastName}` : participant.guestName,
      actorType: participant.participantType,
      action: isWaiting ? 'participant_joined' : 'participant_admitted',
      metadata: { isGuest, waitingRoom: meeting.settings.waitingRoom },
      ipAddress: req.ip,
      userAgent: req.get('User-Agent'),
    });

    const io = req.app.get('io');
    if (io) {
      const participantData = {
        _id: participant._id,
        participantId: participant._id,
        userId: participant.userId,
        guestName: participant.guestName,
        participantType: participant.participantType,
        microphoneState: participant.microphoneState,
        cameraState: participant.cameraState,
        screenShareState: false,
        connectionState: participant.connectionState,
        displayName: participant.userId && req.user ? `${req.user.firstName} ${req.user.lastName}` : participant.guestName,
      };

      if (isWaiting) {
        io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:participant-waiting', participantData);
      } else {
        io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:participant-joined', participantData);
      }
    }

    const iceServers = await getIceServersConfig(req.user?._id);

    res.json({
      message: isWaiting ? 'Join request sent. Waiting for host approval.' : 'Joined meeting successfully',
      meeting: {
        _id: meeting._id,
        meetingId: meeting.meetingId,
        title: meeting.title,
        status: meeting.status,
        settings: meeting.settings,
        hostId: meeting.hostId,
      },
      participant: {
        _id: participant._id,
        userId: participant.userId,
        guestName: participant.guestName,
        participantType: participant.participantType,
        participantToken,
        displayName: participant.userId && req.user ? `${req.user.firstName} ${req.user.lastName}` : participant.guestName,
        microphoneState: participant.microphoneState,
        cameraState: participant.cameraState,
        screenShareState: false,
        raisedHand: !!participant.raisedHand,
        settings: participant.settings,
      },
      iceServers,
      waitingRoom: isWaiting,
    });
  } catch (error) {
    console.error('Error joining meeting:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const leaveMeeting = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { participantToken } = req.body;

    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    if (!participantToken) {
      return res.status(401).json({ message: 'Participant token is required' });
    }

    const candidateQuery = { meetingId: meeting._id, leftAt: null };
    if (req.body.participantId) {
      candidateQuery._id = req.body.participantId;
    } else {
      candidateQuery.$or = [
        ...(req.user?._id ? [{ userId: req.user._id }] : []),
        ...(req.body.name ? [{ guestName: req.body.name, userId: null }] : []),
      ];
      if (!candidateQuery.$or.length) delete candidateQuery.$or;
    }

    const candidates = await MeetingParticipant.find(candidateQuery).select('+participantTokenHash');
    const participant = candidates.find(p => p.verifyParticipantToken(participantToken));

    if (!participant) {
      return res.status(401).json({ message: 'Invalid participant token' });
    }

    const wasHost = participant.participantType === 'host';
    const leftAt = new Date();
    const joinedAt = participant.joinedAt || leftAt;
    participant.leftAt = leftAt;
    participant.leaveReason = 'leave';
    participant.duration = Math.max(0, Math.round((leftAt - joinedAt) / 1000));
    participant.connectionState = 'disconnected';
    await participant.save();

    await MeetingActivity.logActivity({
      meetingId: meeting._id,
      actorId: participant._id,
      actorName: participant.userId && req.user ? `${req.user.firstName} ${req.user.lastName}` : participant.guestName,
      actorType: participant.participantType,
      action: 'participant_left',
      metadata: { duration: participant.duration },
      ipAddress: req.ip,
      userAgent: req.get('User-Agent'),
    });

    if (wasHost && meeting.status === 'live') {
      const nextCohost = await MeetingParticipant.findOne({
        meetingId: meeting._id,
        participantType: 'cohost',
        leftAt: null,
      });

      if (nextCohost) {
        nextCohost.participantType = 'host';
        await nextCohost.save();

        meeting.hostId = nextCohost.userId || nextCohost._id;
        await meeting.save();

        await MeetingActivity.logActivity({
          meetingId: meeting._id,
          actorId: nextCohost._id,
          actorName: nextCohost.guestName || 'Co-host',
          actorType: 'cohost',
          action: 'host_transferred',
          targetParticipantId: nextCohost._id,
          targetName: nextCohost.guestName || 'Co-host',
          metadata: { reason: 'host_left' },
        });

        const io = req.app.get('io');
        if (io) {
          io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:host-changed', {
            newHostId: nextCohost._id,
            newHostName: nextCohost.guestName,
          });
        }
      } else {
        const nextParticipant = await MeetingParticipant.findOne({
          meetingId: meeting._id,
          participantType: 'participant',
          leftAt: null,
        }).sort({ joinedAt: 1 });

        if (nextParticipant) {
          nextParticipant.participantType = 'host';
          await nextParticipant.save();

          meeting.hostId = nextParticipant.userId || nextParticipant._id;
          await meeting.save();

          const io = req.app.get('io');
          if (io) {
            io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:host-changed', {
              newHostId: nextParticipant._id,
              newHostName: nextParticipant.guestName,
            });
          }
        } else {
          meeting.status = 'ended';
          meeting.endedAt = new Date();
          await meeting.save();

          const io = req.app.get('io');
          if (io) {
            io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:ended', { reason: 'host_left_no_participants' });
          }
        }
      }
    }

    const io = req.app.get('io');
    if (io) {
      io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:participant-left', {
        participantId: participant._id,
        participantType: participant.participantType,
        displayName: participant.userId && req.user ? `${req.user.firstName} ${req.user.lastName}` : participant.guestName,
      });
    }

    res.json({ message: 'Left meeting successfully' });
  } catch (error) {
    console.error('Error leaving meeting:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const startMeeting = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const isHost = meeting.hostId.toString() === req.user._id.toString();
    if (!isHost) return res.status(403).json({ message: 'Only the host can start the meeting' });

    if (meeting.status === 'live') {
      return res.status(400).json({ message: 'Meeting is already live' });
    }
    if (['ended', 'cancelled', 'expired'].includes(meeting.status)) {
      return res.status(400).json({ message: 'This meeting can no longer be started' });
    }

    meeting.status = 'live';
    meeting.startedAt = new Date();
    await meeting.save();

    // Admit only participants who were already inside without a join stamp;
    // waiting-room participants (joinedAt null AND still connecting by virtue
    // of the waiting room) are admitted by the host, not by start. Host and
    // co-host records are stamped here.
    await MeetingParticipant.updateMany(
      {
        meetingId: meeting._id,
        leftAt: null,
        joinedAt: null,
        participantType: { $in: ['host', 'cohost'] },
      },
      { $set: { joinedAt: new Date(), connectionState: 'connected' } }
    );

    await MeetingActivity.logActivity({
      meetingId: meeting._id,
      actorId: req.user._id,
      actorName: `${req.user.firstName} ${req.user.lastName}`,
      actorType: 'host',
      action: 'meeting_started',
    });

    const io = req.app.get('io');
    if (io) {
      io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:started', {
        startedAt: meeting.startedAt,
      });
    }

    res.json({ message: 'Meeting started successfully', meeting });
  } catch (error) {
    console.error('Error starting meeting:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const endMeeting = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const isHost = meeting.hostId.toString() === req.user._id.toString();
    if (!isHost) return res.status(403).json({ message: 'Only the host can end the meeting' });

    if (meeting.status === 'ended') {
      return res.status(400).json({ message: 'Meeting is already ended' });
    }
    if (meeting.status === 'cancelled') {
      return res.status(400).json({ message: 'Meeting is cancelled' });
    }

    meeting.status = 'ended';
    meeting.endedAt = new Date();
    if (meeting.startedAt) {
      meeting.duration = Math.round((meeting.endedAt - meeting.startedAt) / 1000);
    }
    await meeting.save();

    const activeParticipants = await MeetingParticipant.find({ meetingId: meeting._id, leftAt: null });
    for (const p of activeParticipants) {
      p.leftAt = meeting.endedAt;
      p.connectionState = 'disconnected';
      if (p.joinedAt) {
        p.duration = Math.max(0, Math.round((meeting.endedAt - p.joinedAt) / 1000));
      }
      await p.save();
    }

    await MeetingActivity.logActivity({
      meetingId: meeting._id,
      actorId: req.user._id,
      actorName: `${req.user.firstName} ${req.user.lastName}`,
      actorType: 'host',
      action: 'meeting_ended',
      metadata: { duration: meeting.duration },
    });

    const io = req.app.get('io');
    if (io) {
      io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:ended', {
        endedAt: meeting.endedAt,
        duration: meeting.duration,
        reason: 'host_ended',
      });
    }

    res.json({ message: 'Meeting ended for all participants', meeting });
  } catch (error) {
    console.error('Error ending meeting:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const admitParticipant = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { participantId } = req.body;

    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const requester = await MeetingParticipant.findOne({
      meetingId: meeting._id,
      userId: req.user._id,
      leftAt: null,
    });
    const isMeetingHost = meeting.hostId.toString() === req.user._id.toString();
    if (!requester || !['host', 'cohost'].includes(requester.participantType)) {
      if (!participantIsHostOrCohost(meeting, req.user._id)) {
        return res.status(403).json({ message: 'Only host or co-host can admit participants' });
      }
    }
    const requesterType = requester?.participantType || (isMeetingHost ? 'host' : 'cohost');

    const participant = await MeetingParticipant.findById(participantId);
    if (!participant || participant.meetingId.toString() !== meeting._id.toString()) {
      return res.status(404).json({ message: 'Participant not found' });
    }

    if (participant.joinedAt) {
      return res.status(400).json({ message: 'Participant already admitted' });
    }

    participant.joinedAt = new Date();
    participant.leftAt = null;
      participant.leaveReason = null;
    participant.connectionState = 'connected';
    await participant.save();

    await MeetingActivity.logActivity({
      meetingId: meeting._id,
      actorId: requester?._id || req.user._id,
      actorName: `${req.user.firstName} ${req.user.lastName}`,
      actorType: requesterType,
      action: 'participant_admitted',
      targetParticipantId: participant._id,
      targetName: participant.guestName,
    });

    const io = req.app.get('io');
    if (io) {
      // Move the participant's waiting-room sockets into the meeting room
      // server-side, so room broadcasts (chat, moderation, ended) reach them
      // even before the client replaces its socket after transitioning.
      io.of('/meeting').in(`participant:${participant._id}`).socketsJoin(`meeting:${meeting._id}`);
      io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:admitted', {
        participantId: participant._id,
        participantType: participant.participantType,
        displayName: participant.guestName,
      });
      io.of('/meeting').to(`participant:${participant._id}`).emit('meeting:admitted', {
        meetingId: meeting.meetingId,
      });
    }

    res.json({ message: 'Participant admitted', participant });
  } catch (error) {
    console.error('Error admitting participant:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const admitAllParticipants = async (req, res) => {
  try {
    const meeting = await resolveMeeting(req.params.meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const requester = await MeetingParticipant.findOne({
      meetingId: meeting._id,
      userId: req.user._id,
      leftAt: null,
    });
    if ((!requester || !['host', 'cohost'].includes(requester.participantType)) && !participantIsHostOrCohost(meeting, req.user._id)) {
      return res.status(403).json({ message: 'Only host or co-host can admit participants' });
    }

    // Includes grace-expired waiters (leftAt set by disconnect finalization);
    // admitting clears leftAt so they can reconnect.
    const waiting = await MeetingParticipant.find({ meetingId: meeting._id, joinedAt: null });
    const io = req.app.get('io');
    for (const participant of waiting) {
      participant.joinedAt = new Date();
      participant.leftAt = null;
      participant.leaveReason = null;
      participant.connectionState = 'connected';
      await participant.save();
      if (io) {
        io.of('/meeting').in(`participant:${participant._id}`).socketsJoin(`meeting:${meeting._id}`);
        io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:admitted', {
          participantId: participant._id,
          participantType: participant.participantType,
          displayName: participant.guestName,
        });
        io.of('/meeting').to(`participant:${participant._id}`).emit('meeting:admitted', {
          meetingId: meeting.meetingId,
        });
      }
    }

    await MeetingActivity.logActivity({
      meetingId: meeting._id,
      actorId: requester?._id || req.user._id,
      actorName: `${req.user.firstName} ${req.user.lastName}`,
      actorType: requester?.participantType || 'host',
      action: 'participant_admitted',
      metadata: { scope: 'all', count: waiting.length },
    });

    res.json({ message: `Admitted ${waiting.length} participant(s)`, admitted: waiting.length });
  } catch (error) {
    console.error('Error admitting all participants:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

// Reconciliation endpoint: lets a waiting participant recover a missed
// admission socket event (DB is the source of truth, socket is transport).
const getParticipantStatus = async (req, res) => {
  try {
    const meeting = await resolveMeeting(req.params.meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const participantId = req.query.participantId;
    const participantToken = req.query.pt || req.header('x-participant-token');
    if (!participantId || !participantToken) {
      return res.status(400).json({ message: 'participantId and participant token are required' });
    }

    const participant = await MeetingParticipant.findOne({ _id: participantId, meetingId: meeting._id })
      .select('+participantTokenHash');
    if (!participant) {
      return res.json({ state: 'not-found' });
    }
    if (!participant.verifyParticipantToken(participantToken)) {
      return res.status(403).json({ message: 'Invalid participant token' });
    }

    const state = participant.leftAt ? 'left' : participant.joinedAt ? 'admitted' : 'waiting';
    res.json({
      state,
      participant: {
        _id: participant._id,
        participantType: participant.participantType,
        joinedAt: participant.joinedAt,
        leftAt: participant.leftAt,
      },
    });
  } catch (error) {
    console.error('Error fetching participant status:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const rejectParticipant = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { participantId } = req.body;

    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const requester = await MeetingParticipant.findOne({
      meetingId: meeting._id,
      userId: req.user._id,
      leftAt: null,
    });
    const isMeetingHost = meeting.hostId.toString() === req.user._id.toString();
    if (!requester || !['host', 'cohost'].includes(requester.participantType)) {
      if (!participantIsHostOrCohost(meeting, req.user._id)) {
        return res.status(403).json({ message: 'Only host or co-host can reject participants' });
      }
    }
    const requesterType = requester?.participantType || (isMeetingHost ? 'host' : 'cohost');

    const participant = await MeetingParticipant.findById(participantId);
    if (!participant || participant.meetingId.toString() !== meeting._id.toString()) {
      return res.status(404).json({ message: 'Participant not found' });
    }
    if (participant.joinedAt) {
      return res.status(400).json({ message: 'Participant is already in the meeting. Use remove instead.' });
    }

    await MeetingActivity.logActivity({
      meetingId: meeting._id,
      actorId: requester?._id || req.user._id,
      actorName: `${req.user.firstName} ${req.user.lastName}`,
      actorType: requesterType,
      action: 'participant_rejected',
      targetParticipantId: participant._id,
      targetName: participant.guestName,
    });

    const io = req.app.get('io');
    if (io) {
      io.of('/meeting').to(`participant:${participant._id}`).emit('meeting:rejected', {
        reason: 'Host denied entry',
      });
    }

    await participant.deleteOne();

    res.json({ message: 'Participant rejected' });
  } catch (error) {
    console.error('Error rejecting participant:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const getParticipants = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const isHost = meeting.hostId.toString() === req.user._id.toString();
    const isCohost = meeting.coHosts.some(id => id.toString() === req.user._id.toString());
    if (!isHost && !isCohost) {
      const participant = await MeetingParticipant.findOne({
        meetingId: meeting._id,
        userId: req.user._id,
        leftAt: null,
      });
      if (!participant) return res.status(403).json({ message: 'Not a participant in this meeting' });
    }

    const participants = await MeetingParticipant.find({ meetingId: meeting._id })
      .populate('userId', 'firstName lastName email photo')
      .sort({ participantType: 1, joinedAt: 1 })
      .lean();

    res.json({
      participants: participants.map(p => ({
        _id: p._id,
        userId: p.userId,
        guestName: p.guestName,
        participantType: p.participantType,
        joinedAt: p.joinedAt,
        leftAt: p.leftAt,
        microphoneState: p.microphoneState,
        cameraState: p.cameraState,
        screenShareState: p.screenShareState,
        connectionState: p.connectionState,
        displayName: p.userId ? `${p.userId.firstName} ${p.userId.lastName}` : p.guestName,
        photo: p.userId?.photo || null,
        settings: p.settings,
      })),
    });
  } catch (error) {
    console.error('Error fetching participants:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const getMessages = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { limit = 100, before } = req.query;

    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    // Logged-in participant by user id, or any participant (incl. guests) by
    // participant token. guestName alone is never trusted.
    const participantToken = req.query.pt || req.header('x-participant-token');
    let participant = null;
    if (req.user?._id) {
      participant = await MeetingParticipant.findOne({
        meetingId: meeting._id,
        userId: req.user._id,
        leftAt: null,
      }).select('+participantTokenHash');
    }
    if (!participant && participantToken) {
      const candidates = await MeetingParticipant.find({ meetingId: meeting._id, leftAt: null }).select('+participantTokenHash');
      participant = candidates.find(p => p.verifyParticipantToken(participantToken)) || null;
    }
    if (!participant) return res.status(403).json({ message: 'Not a participant in this meeting' });

    const messages = await MeetingMessage.getChatHistory(meeting._id, parseInt(limit), before);

    res.json({
      messages: messages.reverse().map(m => ({
        ...m,
        participantId: m.participantId?._id ? String(m.participantId._id) : String(m.participantId),
      })),
    });
  } catch (error) {
    console.error('Error fetching messages:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const transferHost = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { participantId } = req.body;

    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const isHost = meeting.hostId.toString() === req.user._id.toString();
    if (!isHost) return res.status(403).json({ message: 'Only the host can transfer host role' });

    const currentHostParticipant = await MeetingParticipant.findOne({
      meetingId: meeting._id,
      userId: req.user._id,
      leftAt: null,
    });
    if (!currentHostParticipant) return res.status(404).json({ message: 'Host not in meeting' });

    const newHost = await MeetingParticipant.findById(participantId);
    if (!newHost || newHost.meetingId.toString() !== meeting._id.toString()) {
      return res.status(404).json({ message: 'Participant not found' });
    }
    if (newHost.leftAt) return res.status(400).json({ message: 'Participant has left the meeting' });
    if (newHost.participantType === 'host') return res.status(400).json({ message: 'Participant is already host' });
    if (!newHost.userId) return res.status(400).json({ message: 'A guest cannot become the meeting host. Host must be an HRMS user.' });

    currentHostParticipant.participantType = 'cohost';
    await currentHostParticipant.save();

    newHost.participantType = 'host';
    await newHost.save();

    meeting.hostId = newHost.userId || newHost._id;
    meeting.coHosts = meeting.coHosts.filter(id => id.toString() !== (newHost.userId?.toString() || newHost._id.toString()));
    if (!meeting.coHosts.some(id => id.toString() === (currentHostParticipant.userId?.toString() || currentHostParticipant._id.toString()))) {
      meeting.coHosts.push(currentHostParticipant.userId || currentHostParticipant._id);
    }
    await meeting.save();

    await MeetingActivity.logActivity({
      meetingId: meeting._id,
      actorId: currentHostParticipant._id,
      actorName: `${req.user.firstName} ${req.user.lastName}`,
      actorType: 'host',
      action: 'host_transferred',
      targetParticipantId: newHost._id,
      targetName: newHost.guestName || `${newHost.userId?.firstName} ${newHost.userId?.lastName}`,
    });

    const io = req.app.get('io');
    if (io) {
      io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:host-changed', {
        newHostId: newHost._id,
        newHostName: newHost.guestName || `${newHost.userId?.firstName} ${newHost.userId?.lastName}`,
        previousHostId: currentHostParticipant._id,
      });
    }

    res.json({ message: 'Host role transferred successfully' });
  } catch (error) {
    console.error('Error transferring host:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const manageCohost = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { participantId, action } = req.body;

    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const isHost = meeting.hostId.toString() === req.user._id.toString();
    if (!isHost) return res.status(403).json({ message: 'Only the host can manage co-hosts' });

    const participant = await MeetingParticipant.findById(participantId);
    if (!participant || participant.meetingId.toString() !== meeting._id.toString()) {
      return res.status(404).json({ message: 'Participant not found' });
    }
    if (participant.leftAt) return res.status(400).json({ message: 'Participant has left the meeting' });
    if (participant.participantType === 'host') return res.status(400).json({ message: 'Cannot change host role' });

    if (action === 'promote') {
      if (participant.participantType === 'cohost') {
        return res.status(400).json({ message: 'Participant is already a co-host' });
      }
      participant.participantType = 'cohost';
      if (participant.userId && !meeting.coHosts.some(id => id.toString() === participant.userId.toString())) {
        meeting.coHosts.push(participant.userId);
        await meeting.save();
      }
    } else if (action === 'demote') {
      if (participant.participantType !== 'cohost') {
        return res.status(400).json({ message: 'Participant is not a co-host' });
      }
      participant.participantType = 'participant';
      meeting.coHosts = meeting.coHosts.filter(id => id.toString() !== participant.userId?.toString());
      await meeting.save();
    } else {
      return res.status(400).json({ message: 'Invalid action' });
    }

    await participant.save();

    await MeetingActivity.logActivity({
      meetingId: meeting._id,
      actorId: req.user._id,
      actorName: `${req.user.firstName} ${req.user.lastName}`,
      actorType: 'host',
      action: action === 'promote' ? 'cohost_promoted' : 'cohost_demoted',
      targetParticipantId: participant._id,
      targetName: participant.guestName || `${participant.userId?.firstName} ${participant.userId?.lastName}`,
    });

    const io = req.app.get('io');
    if (io) {
      io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:cohost-changed', {
        participantId: participant._id,
        participantType: participant.participantType,
        displayName: participant.guestName || `${participant.userId?.firstName} ${participant.userId?.lastName}`,
      });
    }

    res.json({ message: `Co-host ${action}d successfully` });
  } catch (error) {
    console.error('Error managing co-host:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const moderateParticipant = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { participantId, action } = req.body;

    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const requester = await MeetingParticipant.findOne({
      meetingId: meeting._id,
      userId: req.user._id,
      leftAt: null,
    });
    if (!requester || !['host', 'cohost'].includes(requester.participantType)) {
      return res.status(403).json({ message: 'Only host or co-host can moderate participants' });
    }

    const participant = await MeetingParticipant.findById(participantId);
    if (!participant || participant.meetingId.toString() !== meeting._id.toString()) {
      return res.status(404).json({ message: 'Participant not found' });
    }
    if (participant.leftAt) return res.status(400).json({ message: 'Participant has left the meeting' });
    if (participant.participantType === 'host') return res.status(400).json({ message: 'Cannot moderate the host' });
    if (participant.participantType === 'cohost' && requester.participantType !== 'host') {
      return res.status(403).json({ message: 'Only the host can moderate co-hosts' });
    }

    const io = req.app.get('io');

    switch (action) {
      case 'mute':
        participant.microphoneState = false;
        participant.settings.canUnmuteSelf = false;
        break;
      case 'unmute':
        participant.microphoneState = true;
        participant.settings.canUnmuteSelf = true;
        break;
      case 'disable_camera':
        participant.cameraState = false;
        participant.settings.canPublishCamera = false;
        break;
      case 'enable_camera':
        participant.cameraState = true;
        participant.settings.canPublishCamera = true;
        break;
      case 'remove':
        participant.leftAt = new Date();
        participant.connectionState = 'disconnected';
        if (participant.joinedAt) {
          participant.duration = Math.max(0, Math.round((participant.leftAt - participant.joinedAt) / 1000));
        }
        break;
      default:
        return res.status(400).json({ message: 'Invalid moderation action' });
    }

    await participant.save();

    await MeetingActivity.logActivity({
      meetingId: meeting._id,
      actorId: requester._id,
      actorName: `${req.user.firstName} ${req.user.lastName}`,
      actorType: requester.participantType,
      action: {
        mute: 'participant_muted',
        unmute: 'participant_unmuted',
        disable_camera: 'participant_camera_disabled',
        enable_camera: 'participant_camera_enabled',
        remove: 'participant_removed',
      }[action] || 'participant_muted',
      targetParticipantId: participant._id,
      targetName: participant.guestName || `${participant.userId?.firstName} ${participant.userId?.lastName}`,
    });

    if (io) {
      io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:participant-moderated', {
        participantId: participant._id,
        action,
        participantType: participant.participantType,
        microphoneState: participant.microphoneState,
        cameraState: participant.cameraState,
        displayName: participant.guestName || `${participant.userId?.firstName} ${participant.userId?.lastName}`,
      });
      io.of('/meeting').to(`participant:${participant._id}`).emit('meeting:moderated', { action });
    }

    res.json({ message: `Participant ${action}d successfully`, participant });
  } catch (error) {
    console.error('Error moderating participant:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const lockMeeting = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { lock } = req.body;

    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const isHost = meeting.hostId.toString() === req.user._id.toString();
    if (!isHost) return res.status(403).json({ message: 'Only the host can lock/unlock the meeting' });

    meeting.settings.lockMeeting = lock;
    await meeting.save();

    await MeetingActivity.logActivity({
      meetingId: meeting._id,
      actorId: req.user._id,
      actorName: `${req.user.firstName} ${req.user.lastName}`,
      actorType: 'host',
      action: lock ? 'meeting_locked' : 'meeting_unlocked',
    });

    const io = req.app.get('io');
    if (io) {
      io.of('/meeting').to(`meeting:${meeting._id}`).emit('meeting:locked', { locked: lock });
    }

    res.json({ message: `Meeting ${lock ? 'locked' : 'unlocked'} successfully`, locked: lock });
  } catch (error) {
    console.error('Error locking meeting:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const getIceServersConfig = async (userId) => {
  try {
    const crypto = require('crypto');
    const TURN_CREDENTIAL_TTL_SECONDS = parseInt(process.env.TURN_CREDENTIAL_TTL_SECONDS) || 3600;
    const DEFAULT_STUN_URLS = process.env.STUN_SERVER_URL
      ? process.env.STUN_SERVER_URL.split(',').map(u => u.trim()).filter(Boolean)
      : ['stun:stun.l.google.com:19302'];

    const iceServers = [{ urls: DEFAULT_STUN_URLS }];

    if (process.env.TURN_SERVER_URL) {
      const turnUrls = process.env.TURN_SERVER_URL.split(',').map(u => u.trim()).filter(Boolean);
      const username = process.env.TURN_USERNAME;
      const secret = process.env.TURN_STATIC_AUTH_SECRET;

      if (secret) {
        const expiry = Math.floor(Date.now() / 1000) + TURN_CREDENTIAL_TTL_SECONDS;
        const turnUsername = `${expiry}:${userId || 'anonymous'}`;
        const hmac = crypto.createHmac('sha1', secret).update(turnUsername).digest('base64');

        iceServers.push({
          urls: turnUrls.map(u => u.startsWith('turn:') ? `${u}?transport=udp` : u).concat(
            turnUrls.map(u => u.startsWith('turn:') ? `${u}?transport=tcp` : u)
          ).filter(Boolean),
          username: turnUsername,
          credential: hmac,
        });
      } else if (username && process.env.TURN_CREDENTIAL) {
        iceServers.push({
          urls: turnUrls,
          username,
          credential: process.env.TURN_CREDENTIAL,
        });
      }
    }

    const hasTurn = iceServers.length > 1;
    return {
      iceServers,
      credentialMode: hasTurn ? (process.env.TURN_STATIC_AUTH_SECRET ? 'hmac' : 'static') : null,
      ttlSeconds: hasTurn && process.env.TURN_STATIC_AUTH_SECRET ? TURN_CREDENTIAL_TTL_SECONDS : null,
      expiresAt: hasTurn && process.env.TURN_STATIC_AUTH_SECRET
        ? new Date(Date.now() + TURN_CREDENTIAL_TTL_SECONDS * 1000).toISOString()
        : null,
    };
  } catch (error) {
    console.error('Error building ICE servers:', error);
    return {
      iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }],
      credentialMode: null,
      ttlSeconds: null,
    };
  }
  };

const getMeetingHistory = async (req, res) => {
  try {
    const { status, page = 1, limit = 20, from, to, search } = req.query;
    const userId = req.user._id;

    const query = {
      $or: [
        { hostId: userId },
        { coHosts: userId },
        { invitedUsers: userId },
      ],
    };

    if (status && status !== 'all') query.status = status;
    if (search && search.trim()) {
      const rx = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$and = [{ $or: [{ title: rx }, { description: rx }, { meetingId: rx }] }];
    }
    if (from || to) {
      query.createdAt = {};
      if (from) query.createdAt.$gte = new Date(from);
      if (to) query.createdAt.$lte = new Date(to);
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [meetings, total] = await Promise.all([
      Meeting.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .populate('hostId', 'firstName lastName email photo')
        .lean(),
      Meeting.countDocuments(query),
    ]);

    const counts = await MeetingParticipant.aggregate([
      { $match: { meetingId: { $in: meetings.map(m => m._id) } } },
      { $group: { _id: '$meetingId', count: { $sum: 1 } } },
    ]);
    const countMap = new Map(counts.map(p => [String(p._id), p.count]));

    res.json({
      meetings: meetings.map(m => ({
        ...m,
        joinUrl: buildJoinUrl(m),
        isHost: m.hostId?._id?.toString() === userId.toString(),
        participantCount: countMap.get(String(m._id)) || 0,
        hostName: m.hostId ? `${m.hostId.firstName} ${m.hostId.lastName}` : 'Unknown',
        hostPhoto: m.hostId?.photo || null,
      })),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (error) {
    console.error('Error fetching meeting history:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const getAttendance = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const isHost = meeting.hostId.toString() === req.user._id.toString();
    const isCohost = meeting.coHosts.some(id => id.toString() === req.user._id.toString());
    if (!isHost && !isCohost) {
      return res.status(403).json({ message: 'Only host or co-host can view attendance' });
    }

    const participants = await MeetingParticipant.find({ meetingId: meeting._id })
      .populate('userId', 'firstName lastName email photo')
      .lean();

    const attendance = participants.map(p => ({
      participantId: p._id,
      userId: p.userId?._id || null,
      displayName: p.userId ? `${p.userId.firstName} ${p.userId.lastName}` : p.guestName,
      participantType: p.participantType,
      joinedAt: p.joinedAt,
      leftAt: p.leftAt,
      duration: p.duration || 0,
    }));

    res.json({ attendance });
  } catch (error) {
    console.error('Error fetching attendance:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const exportAttendance = async (req, res) => {
  try {
    const { meetingId } = req.params;
    const meeting = await resolveMeeting(meetingId);
    if (!meeting) return res.status(404).json({ message: 'Meeting not found' });

    const isHost = meeting.hostId.toString() === req.user._id.toString();
    const isCohost = meeting.coHosts.some(id => id.toString() === req.user._id.toString());
    if (!isHost && !isCohost) {
      return res.status(403).json({ message: 'Only host or co-host can export attendance' });
    }

    const participants = await MeetingParticipant.find({ meetingId: meeting._id })
      .populate('userId', 'firstName lastName email')
      .lean();

    const csvHeader = 'Participant Name,Type,Email,Joined At,Left At,Duration (seconds)\n';
    const csvRows = participants.map(p => {
      const name = p.userId ? `${p.userId.firstName} ${p.userId.lastName}` : p.guestName;
      const email = p.userId?.email || '';
      const joined = p.joinedAt ? new Date(p.joinedAt).toISOString() : '';
      const left = p.leftAt ? new Date(p.leftAt).toISOString() : '';
      const duration = p.duration || 0;
      return `"${name}","${p.participantType}","${email}","${joined}","${left}",${duration}`;
    }).join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="attendance-${meeting.meetingId}-${new Date().toISOString().split('T')[0]}.csv"`);
    res.send(csvHeader + csvRows);
  } catch (error) {
    console.error('Error exporting attendance:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

const getIceServers = async (req, res) => {
  try {
    const iceConfig = await getIceServersConfig(req.user._id);
    res.set('Cache-Control', 'no-store');
    res.json(iceConfig);
  } catch (error) {
    console.error('Error fetching ICE servers:', error);
    res.json({
      iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }],
      credentialMode: null,
      ttlSeconds: null,
      warning: 'TURN credentials temporarily unavailable',
    });
  }
};

module.exports = {
  createMeeting,
  getMeetings,
  getMeetingById,
  updateMeeting,
  deleteMeeting,
  joinMeeting,
  leaveMeeting,
  startMeeting,
  endMeeting,
  admitParticipant,
  admitAllParticipants,
  getParticipantStatus,
  rejectParticipant,
  getParticipants,
  getMessages,
  transferHost,
  manageCohost,
  moderateParticipant,
  lockMeeting,
  getMeetingHistory,
  getAttendance,
  exportAttendance,
  getIceServers,
  getPublicMeeting,
};