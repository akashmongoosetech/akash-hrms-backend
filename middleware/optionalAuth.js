const jwt = require('jsonwebtoken');
const User = require('../models/User');

// Attaches req.user when a valid HRMS JWT is present, otherwise continues as
// an unauthenticated guest. Never rejects: meeting join/validate endpoints
// must work for guests holding a valid meeting link, while still knowing the
// identity of logged-in employees.
const optionalAuth = async (req, res, next) => {
  try {
    const authHeader = req.header('Authorization');
    if (!authHeader) return next();
    const token = authHeader.replace('Bearer ', '');
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const user = await User.findById(payload.id);
    if (user && user.status !== 'Deleted') req.user = user;
    return next();
  } catch (err) {
    return next();
  }
};

module.exports = optionalAuth;
