const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const User = require('../models/User');
const DeletedEmployee = require('../models/DeletedEmployee');
const Notification = require('../models/Notification');
const { logAudit } = require('../services/auditService');
const { sendForgotPasswordEmail, sendPasswordChangedEmail } = require('../services/email/emailService');

// Signup accepts multipart/form-data, so every field arrives as a string.
// The same controller is also reachable with a JSON body. Parse defensively:
// a malformed skills/salary field must not turn a user mistake into a 500.
const parseJsonField = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

const parseSkills = (value) => {
  if (Array.isArray(value)) return value.filter(Boolean);
  if (typeof value !== 'string' || !value.trim()) return [];
  const parsed = parseJsonField(value, undefined);
  if (Array.isArray(parsed)) return parsed.filter(Boolean);
  if (typeof parsed === 'string') return [parsed];
  // Accept "React, Node" as well as a JSON array.
  return value.split(',').map((s) => s.trim()).filter(Boolean);
};

const nextEmployeeCode = async () => {
  // Sort numerically. A plain string sort puts "SOEM999" above "SOEM1000",
  // which would then keep re-issuing an already used code and block signups.
  const [result] = await User.aggregate([
    { $match: { employeeCode: { $regex: /^SOEM\d+$/ } } },
    {
      $project: {
        number: { $toInt: { $substrCP: ['$employeeCode', 4, 24] } },
      },
    },
    { $group: { _id: null, highest: { $max: '$number' } } },
  ]);

  const nextNumber =
    result && Number.isFinite(result.highest) ? result.highest + 1 : 1;

  return `SOEM${nextNumber.toString().padStart(3, '0')}`;
};

const signup = async (req, res) => {
  try {
    const {
      firstName, lastName, email, gender, dob, joiningDate,
      mobile1, mobile2, password, address1, address2,
      emergencyContact1, emergencyContact2, emergencyContact3,
      skillsFrontend, skillsBackend, bankAccountName, bankAccountNo,
      bankName, ifscCode, bankAddress, salaryDetails,
      aadharCardNumber, drivingLicenseNumber, panCardNumber,
      facebook, twitter, linkedin, instagram, upworkProfile
    } = req.body;

    // The schema lowercases email on save, so queries must normalize too.
    // Otherwise "John@x.com" then "john@x.com" passes the pre-check and then
    // blows up on the unique index with a 500.
    const normalizedEmail = String(email || '').trim().toLowerCase();

    if (!firstName || !lastName || !normalizedEmail || !password) {
      return res.status(400).json({ message: 'Missing required fields' });
    }

    const existing = await User.findOne({ email: normalizedEmail });
    if (existing) return res.status(409).json({ message: 'Email already registered' });

    const hashed = await bcrypt.hash(password, 10);

    const salary = parseJsonField(salaryDetails, {});

    const userData = {
      firstName, lastName, email: normalizedEmail, gender, dob, joiningDate,
      mobile1, mobile2, password: hashed, address1, address2,
      emergencyContact1, emergencyContact2, emergencyContact3,
      skillsFrontend: parseSkills(skillsFrontend),
      skillsBackend: parseSkills(skillsBackend),
      bankAccountName, bankAccountNo, bankName, ifscCode, bankAddress,
      salaryDetails: salary && typeof salary === 'object' && !Array.isArray(salary) ? salary : {},
      aadharCardNumber, drivingLicenseNumber, panCardNumber,
      facebook, twitter, linkedin, instagram, upworkProfile,
    };

    if (req.files) {
      if (req.files['aadharCardFile']) userData.aadharCardFile = req.files['aadharCardFile'][0].path;
      if (req.files['panCardFile']) userData.panCardFile = req.files['panCardFile'][0].path;
      if (req.files['drivingLicenseFile']) userData.drivingLicenseFile = req.files['drivingLicenseFile'][0].path;
      if (req.files['resume']) userData.resume = req.files['resume'][0].path;
      if (req.files['photo']) userData.photo = req.files['photo'][0].path;
    }

    // Public self-registration always creates an Employee. Elevated roles must be
    // assigned by an Admin/SuperAdmin through POST /api/users.
    userData.role = 'Employee';

    // employeeCode is uniquely indexed (non-sparse on existing databases), so a
    // missing value would collide with any other user that has no code. Two
    // simultaneous signups can still race for the same number, so retry once
    // with a freshly computed code before giving up.
    let user;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        user = await new User({ ...userData, employeeCode: await nextEmployeeCode() }).save();
        break;
      } catch (err) {
        const codeClash = err && err.code === 11000 && err.keyPattern && err.keyPattern.employeeCode;
        if (codeClash && attempt === 0) continue;
        throw err;
      }
    }

    return res.status(201).json({ message: 'User created', userId: user._id });
  } catch (err) {
    // Never leak driver internals or the raw message to the client.
    console.error('signup failed:', err && err.message);

    if (err && err.name === 'ValidationError') {
      return res.status(400).json({
        message: 'Validation failed',
        fields: Object.keys(err.errors || {})
      });
    }

    if (err && err.code === 11000) {
      const field = Object.keys(err.keyPattern || err.keyValue || {})[0];
      const message = field === 'email'
        ? 'Email already registered'
        : 'Could not allocate an employee code, please retry';
      return res.status(409).json({ message });
    }

    return res.status(500).json({ message: 'Server error' });
  }
};

const login = async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ message: 'Missing email or password' });

    // Check if email belongs to a deleted employee
    const deletedEmployee = await DeletedEmployee.findOne({ email });
    if (deletedEmployee) {
      return res.status(403).json({ message: 'Your Account is Suspended. Please Contact Admin.' });
    }

    const user = await User.findOne({ email });
    if (!user || user.status === 'Deleted') return res.status(401).json({ message: 'Invalid credentials' });

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      // Audit log failed login attempt
      await logAudit({
        actorId: user._id,
        action: 'LOGIN_FAILED',
        description: `Failed login attempt for ${email}`,
        entityType: 'User',
        entityId: user._id,
        entityName: `${user.firstName} ${user.lastName}`.trim(),
        severity: 'medium',
        status: 'failure',
        errorMessage: 'Invalid credentials',
        request: req,
      }).catch(err => console.error('Audit log failed:', err));
      
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '7d' });
    const refreshToken = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '30d' });

    // Audit log successful login
    await logAudit({
      actorId: user._id,
      action: 'LOGIN_SUCCESS',
      description: `User ${user.firstName} ${user.lastName} logged in`,
      entityType: 'User',
      entityId: user._id,
      entityName: `${user.firstName} ${user.lastName}`.trim(),
      severity: 'low',
      status: 'success',
      request: req,
    }).catch(err => console.error('Audit log failed:', err));

    // Get unread notifications count
    const unreadCount = await Notification.countDocuments({ user: user._id, read: false });

    // Send login notification to all employees
    const employees = await User.find({ role: 'Employee' });
    const io = req.app.get('io');
    employees.forEach(employee => {
      io.emit(`login-notification-${employee._id}`, {
        type: 'employee_login',
        message: `${user.firstName} ${user.lastName} has logged in`,
        user: { _id: user._id, firstName: user.firstName, lastName: user.lastName }
      });
    });

    // Emit logout to terminate previous sessions
    io.to(user._id.toString()).emit('logout', { reason: 'new_login' });

    return res.json({
      token,
      refreshToken,
      role: user.role,
      userId: user._id,
      firstName: user.firstName,
      lastName: user.lastName,
      unreadNotifications: unreadCount
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
};

const forgotPassword = async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ message: 'Email is required' });

    const user = await User.findOne({ email });
    if (!user) return res.status(404).json({ message: 'User not found' });

    // Generate reset token
    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenHash = crypto.createHash('sha256').update(resetToken).digest('hex');

    // Set token and expiry (1 hour)
    user.resetPasswordToken = resetTokenHash;
    user.resetPasswordExpires = Date.now() + 3600000; // 1 hour
    await user.save();

    // Send email via Brevo
    const resetUrl = `${process.env.FRONTEND_URL}/reset-password/${resetToken}`;
    await sendForgotPasswordEmail(user, resetUrl);
    
    res.json({ message: 'Password reset email sent' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
};

const resetPassword = async (req, res) => {
  try {
    const { token, password } = req.body;
    if (!token || !password) return res.status(400).json({ message: 'Token and password are required' });

    // Hash the token to compare with stored hash
    const resetTokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const user = await User.findOne({
      resetPasswordToken: resetTokenHash,
      resetPasswordExpires: { $gt: Date.now() }
    });

    if (!user) return res.status(400).json({ message: 'Invalid or expired token' });

    // Hash new password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Update password and clear reset token
    user.password = hashedPassword;
    user.resetPasswordToken = undefined;
    user.resetPasswordExpires = undefined;
    await user.save();

    // Send password changed confirmation email
    await sendPasswordChangedEmail(user);

    res.json({ message: 'Password reset successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
  }
};

const refreshToken = async (req, res) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) return res.status(400).json({ message: 'Refresh token is required' });

    let payload;
    try {
      payload = jwt.verify(refreshToken, process.env.JWT_SECRET);
    } catch (err) {
      return res.status(401).json({ message: 'Invalid or expired refresh token' });
    }

    const user = await User.findById(payload.id);
    if (!user || user.status === 'Deleted') return res.status(401).json({ message: 'User not found or deleted' });

    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '7d' });
    const newRefreshToken = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '30d' });

    const unreadCount = await Notification.countDocuments({ user: user._id, read: false });

    return res.json({
      token,
      refreshToken: newRefreshToken,
      role: user.role,
      userId: user._id,
      firstName: user.firstName,
      lastName: user.lastName,
      unreadNotifications: unreadCount
    });
  } catch (err) {
    console.error('refreshToken error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

module.exports = { signup, login, forgotPassword, resetPassword, refreshToken };

