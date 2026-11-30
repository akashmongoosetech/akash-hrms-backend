const Location = require('../models/Location');
const User = require('../models/User');
const GeoFence = require('../models/GeoFence');
const GeoFenceAlert = require('../models/GeoFenceAlert');

// Configuration
const FRESHNESS_THRESHOLD_MS = Number(
  process.env.LOCATION_FRESHNESS_THRESHOLD_MS || 120000
); // 2 minutes default

const DUPLICATE_WINDOW_MS = Number(
  process.env.LOCATION_DUPLICATE_WINDOW_MS || 5000
); // 5 seconds duplicate suppression window

// In-memory duplicate request protection: employeeId -> last timestamp
const duplicateWindow = new Map();

// Calculate distance between two coordinates using Haversine formula
const calculateDistance = (lat1, lon1, lat2, lon2) => {
  const R = 6371e3; // Earth's radius in meters
  const φ1 = (lat1 * Math.PI) / 180;
  const φ2 = (lat2 * Math.PI) / 180;
  const Δφ = ((lat2 - lat1) * Math.PI) / 180;
  const Δλ = ((lon2 - lon1) * Math.PI) / 180;

  const a =
    Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
    Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c; // Distance in meters
};

// Validate latitude (-90 to 90)
const validateLatitude = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num) || num < -90 || num > 90) {
    throw new Error('Invalid latitude. Must be between -90 and 90.');
  }
  return num;
};

// Validate longitude (-180 to 180)
const validateLongitude = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num) || num < -180 || num > 180) {
    throw new Error('Invalid longitude. Must be between -180 and 180.');
  }
  return num;
};

// Validate accuracy (non-negative)
const validateAccuracy = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error('Invalid accuracy. Must be a non-negative number.');
  }
  return num;
};

// Validate timestamp
const validateTimestamp = (value) => {
  if (!value) return new Date();
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error('Invalid timestamp.');
  }
  return parsed;
};

// Check geofences and create alerts if needed
const checkGeofences = async (employeeId, latitude, longitude) => {
  try {
    const geoFences = await GeoFence.find({ isActive: true });
    const alerts = [];

    for (const fence of geoFences) {
      const distance = calculateDistance(
        latitude,
        longitude,
        fence.centerLatitude,
        fence.centerLongitude
      );

      const wasInside = await checkIfWasInside(employeeId, fence._id);
      const isInside = distance <= fence.radius;

      if (isInside && !wasInside && fence.alertOnEnter) {
        const alert = await GeoFenceAlert.create({
          employeeId,
          geoFenceId: fence._id,
          geoFenceName: fence.name,
          alertType: 'ENTER',
          employeeLatitude: latitude,
          employeeLongitude: longitude,
          distance: Math.round(distance)
        });
        alerts.push(alert);
      } else if (!isInside && wasInside && fence.alertOnExit) {
        const alert = await GeoFenceAlert.create({
          employeeId,
          geoFenceId: fence._id,
          geoFenceName: fence.name,
          alertType: 'EXIT',
          employeeLatitude: latitude,
          employeeLongitude: longitude,
          distance: Math.round(distance)
        });
        alerts.push(alert);
      }

      await updateGeofenceStatus(employeeId, fence._id, isInside);
    }

    return alerts;
  } catch (error) {
    console.error('Error checking geofences:', error);
    return [];
  }
};

// Helper to track if employee was inside a geofence (simple in-memory tracking)
const geofenceStatus = new Map();

const checkIfWasInside = async (employeeId, geoFenceId) => {
  const key = `${employeeId}_${geoFenceId}`;
  return geofenceStatus.get(key) || false;
};

const updateGeofenceStatus = async (employeeId, geoFenceId, isInside) => {
  const key = `${employeeId}_${geoFenceId}`;
  geofenceStatus.set(key, isInside);
};

// @desc    Update employee location
// @route   POST /api/location/update
// @access  Private (Employee)
const updateLocation = async (req, res) => {
  try {
    const { latitude, longitude, accuracy, timestamp, altitude, heading, speed, deviceInfo, address } = req.body;
    const employeeId = req.user._id;

    // Validate coordinates
    const lat = validateLatitude(latitude);
    const lon = validateLongitude(longitude);
    const acc = validateAccuracy(accuracy);
    const ts = validateTimestamp(timestamp);

    // Duplicate request protection: ignore updates within the duplicate window
    const now = Date.now();
    const lastUpdate = duplicateWindow.get(String(employeeId));
    if (lastUpdate && now - lastUpdate < DUPLICATE_WINDOW_MS) {
      return res.status(200).json({
        success: true,
        message: 'Duplicate location update suppressed',
        data: null
      });
    }
    duplicateWindow.set(String(employeeId), now);

    // Clean up old entries in duplicate window map (prevent memory leak)
    if (duplicateWindow.size > 10000) {
      const cutoff = now - DUPLICATE_WINDOW_MS * 10;
      for (const [key, val] of duplicateWindow.entries()) {
        if (val < cutoff) duplicateWindow.delete(key);
      }
    }

    // Update location in database
    const location = await Location.updateLatestLocation(employeeId, {
      latitude: lat,
      longitude: lon,
      accuracy: acc,
      altitude: altitude !== undefined ? Number(altitude) : null,
      heading: heading !== undefined ? Number(heading) : null,
      speed: speed !== undefined ? Number(speed) : null,
      deviceInfo: deviceInfo || {},
      address: address || '',
      timestamp: ts,
      trackingStatus: 'Active'
    });

    // Check geofences
    const alerts = await checkGeofences(employeeId, lat, lon);

    // Get employee details for socket emission
    const employee = await User.findById(employeeId).select('firstName lastName email photo department role');

    // Emit location update to tracking admins room via Socket.io
    const io = req.app.get('io');
    if (io) {
      io.to('tracking-admins').emit('tracking:location:update', {
        employeeId,
        employee,
        location: {
          latitude: lat,
          longitude: lon,
          accuracy: acc,
          altitude: location.altitude,
          heading: location.heading,
          speed: location.speed,
          timestamp: location.timestamp,
          trackingStatus: location.trackingStatus
        },
        alerts
      });
    }

    res.status(201).json({
      success: true,
      data: location,
      alerts
    });
  } catch (error) {
    console.error('Error updating location:', error);
    res.status(400).json({ message: error.message || 'Server error updating location' });
  }
};

// @desc    Stop tracking for employee
// @route   POST /api/location/stop
// @access  Private (Employee)
const stopTracking = async (req, res) => {
  try {
    const employeeId = req.user._id;

    // Stop tracking in database
    await Location.stopTracking(employeeId);

    // Disable tracking on user record
    await User.findByIdAndUpdate(employeeId, { trackingEnabled: false });

    // Emit stop event to tracking admins
    const io = req.app.get('io');
    if (io) {
      io.to('tracking-admins').emit('tracking:stopped', {
        employeeId,
        timestamp: new Date(),
        trackingStatus: 'Inactive'
      });
    }

    res.json({
      success: true,
      message: 'Tracking stopped successfully',
      trackingStatus: 'Inactive'
    });
  } catch (error) {
    console.error('Error stopping tracking:', error);
    res.status(500).json({ message: 'Server error stopping tracking' });
  }
};

// @desc    Get all live locations
// @route   GET /api/location/live
// @access  Private (Admin)
const getLiveLocations = async (req, res) => {
  try {
    // Get all latest locations with employee details
    const locations = await Location.aggregate([
      { $sort: { timestamp: -1 } },
      {
        $group: {
          _id: '$employeeId',
          location: { $first: '$$ROOT' }
        }
      },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'employee'
        }
      },
      { $unwind: '$employee' },
      {
        $project: {
          _id: '$location._id',
          employeeId: '$_id',
          employeeName: { $concat: ['$employee.firstName', ' ', '$employee.lastName'] },
          employeeEmail: '$employee.email',
          employeePhoto: '$employee.photo',
          department: '$employee.department',
          role: '$employee.role',
          latitude: '$location.latitude',
          longitude: '$location.longitude',
          accuracy: '$location.accuracy',
          altitude: '$location.altitude',
          heading: '$location.heading',
          speed: '$location.speed',
          timestamp: '$location.timestamp',
          trackingStatus: '$location.trackingStatus',
          isLatest: '$location.isLatest'
        }
      },
      {
        $addFields: {
          isStale: {
            $gte: [
              { $subtract: [new Date(), '$location.timestamp'] },
              FRESHNESS_THRESHOLD_MS
            ]
          }
        }
      },
      {
        $addFields: {
          isOnline: {
            $and: [
              { $eq: ['$location.trackingStatus', 'Active'] },
              { $eq: ['$isStale', false] }
            ]
          }
        }
      }
    ]);

    res.json({
      success: true,
      count: locations.length,
      data: locations,
      freshnessThresholdMs: FRESHNESS_THRESHOLD_MS
    });
  } catch (error) {
    console.error('Error getting live locations:', error);
    res.status(500).json({ message: 'Server error getting live locations' });
  }
};

// @desc    Get employee route history
// @route   GET /api/location/history/:employeeId
// @access  Private (Admin)
const getLocationHistory = async (req, res) => {
  try {
    const { employeeId } = req.params;
    const { startDate, endDate, page = 1, limit = 100 } = req.query;

    // Build query
    const query = { employeeId };

    if (startDate || endDate) {
      query.timestamp = {};
      if (startDate) query.timestamp.$gte = new Date(startDate);
      if (endDate) query.timestamp.$lte = new Date(endDate);
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [total, locations] = await Promise.all([
      Location.countDocuments(query),
      Location.find(query)
        .select('latitude longitude timestamp accuracy altitude heading speed trackingStatus')
        .sort({ timestamp: 1 })
        .skip(skip)
        .limit(parseInt(limit))
    ]);

    res.json({
      success: true,
      count: locations.length,
      total,
      data: locations,
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(total / parseInt(limit)),
        totalItems: total,
        itemsPerPage: parseInt(limit)
      }
    });
  } catch (error) {
    console.error('Error getting location history:', error);
    res.status(500).json({ message: 'Server error getting location history' });
  }
};

// @desc    Get single employee current location
// @route   GET /api/location/current/:employeeId
// @access  Private (Admin)
const getCurrentLocation = async (req, res) => {
  try {
    const { employeeId } = req.params;

    const location = await Location.findOne({ employeeId, isLatest: true })
      .select('latitude longitude accuracy altitude heading speed timestamp trackingStatus address deviceInfo');

    if (!location) {
      return res.status(404).json({ message: 'No location found for this employee' });
    }

    const employee = await User.findById(employeeId).select('firstName lastName email photo department role');

    const isStale = Date.now() - new Date(location.timestamp).getTime() > FRESHNESS_THRESHOLD_MS;
    const isOnline = location.trackingStatus === 'Active' && !isStale;

    res.json({
      success: true,
      data: {
        ...location.toObject(),
        employee,
        isOnline,
        isStale
      }
    });
  } catch (error) {
    console.error('Error getting current location:', error);
    res.status(500).json({ message: 'Server error getting current location' });
  }
};

// @desc    Get my location (for employee)
// @route   GET /api/location/my-location
// @access  Private (Employee)
const getMyLocation = async (req, res) => {
  try {
    const employeeId = req.user._id;

    const location = await Location.findOne({ employeeId, isLatest: true })
      .select('latitude longitude accuracy altitude heading speed timestamp trackingStatus address deviceInfo');

    if (!location) {
      return res.status(404).json({ message: 'No location found' });
    }

    const isStale = Date.now() - new Date(location.timestamp).getTime() > FRESHNESS_THRESHOLD_MS;
    const isOnline = location.trackingStatus === 'Active' && !isStale;

    res.json({
      success: true,
      data: {
        ...location.toObject(),
        isOnline,
        isStale
      }
    });
  } catch (error) {
    console.error('Error getting my location:', error);
    res.status(500).json({ message: 'Server error getting location' });
  }
};

// @desc    Get employees for tracking dropdown
// @route   GET /api/location/employees
// @access  Private (Admin, SuperAdmin)
const getEmployeesForTracking = async (req, res) => {
  try {
    const { search, page = 1, limit = 100 } = req.query;

    // Build query - only Active employees
    const query = { status: 'Active', role: { $ne: 'SuperAdmin' } };

    // Add search filter by name, email, or employeeCode
    if (search) {
      query.$or = [
        { firstName: { $regex: search, $options: 'i' } },
        { lastName: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
        { employeeCode: { $regex: search, $options: 'i' } }
      ];
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const totalEmployees = await User.countDocuments(query);
    const employees = await User.find(query)
      .select('firstName lastName email photo employeeCode department role status trackingEnabled')
      .populate('department', 'name')
      .sort({ firstName: 1, lastName: 1 })
      .skip(skip)
      .limit(parseInt(limit));

    // Get latest locations for online status
    const latestLocations = await Location.aggregate([
      { $sort: { timestamp: -1 } },
      {
        $group: {
          _id: '$employeeId',
          location: { $first: '$$ROOT' }
        }
      }
    ]);

    const locationMap = {};
    latestLocations.forEach(loc => {
      const fiveMinutesAgo = new Date(Date.now() - FRESHNESS_THRESHOLD_MS);
      const isStale = loc.location.timestamp < fiveMinutesAgo;
      locationMap[String(loc._id)] = {
        latitude: loc.location.latitude,
        longitude: loc.location.longitude,
        accuracy: loc.location.accuracy,
        timestamp: loc.location.timestamp,
        trackingStatus: loc.location.trackingStatus,
        isOnline: loc.location.trackingStatus === 'Active' && !isStale,
        isStale
      };
    });

    // Enhance employees with location data
    const enhancedEmployees = employees.map(emp => {
      const loc = locationMap[String(emp._id)] || {};
      const departmentName = emp.department && typeof emp.department === 'object' ? emp.department.name : '';
      return {
        _id: emp._id,
        employeeId: emp._id,
        employeeName: `${emp.firstName} ${emp.lastName}`,
        employeeEmail: emp.email,
        employeePhoto: emp.photo,
        employeeCode: emp.employeeCode,
        department: departmentName,
        role: emp.role,
        status: emp.status,
        trackingEnabled: emp.trackingEnabled,
        isOnline: loc.isOnline || false,
        isStale: loc.isStale || false,
        trackingStatus: loc.trackingStatus || null,
        accuracy: loc.accuracy,
        timestamp: loc.timestamp
      };
    });

    res.json({
      success: true,
      count: enhancedEmployees.length,
      data: enhancedEmployees,
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(totalEmployees / parseInt(limit)),
        totalItems: totalEmployees,
        itemsPerPage: parseInt(limit)
      }
    });
  } catch (error) {
    console.error('Error getting employees for tracking:', error);
    res.status(500).json({ message: 'Server error getting employees for tracking' });
  }
};

// @desc    Get location status (online/offline/stale)
// @route   GET /api/location/status/:employeeId
// @access  Private (Admin, SuperAdmin)
const getLocationStatus = async (req, res) => {
  try {
    const { employeeId } = req.params;

    const location = await Location.findOne({ employeeId, isLatest: true })
      .sort({ timestamp: -1 })
      .select('timestamp trackingStatus');

    if (!location) {
      return res.json({
        success: true,
        data: { isOnline: false, isStale: false, trackingStatus: 'Offline', lastSeen: null }
      });
    }

    const isStale = Date.now() - new Date(location.timestamp).getTime() > FRESHNESS_THRESHOLD_MS;
    const isOnline = location.trackingStatus === 'Active' && !isStale;

    res.json({
      success: true,
      data: {
        isOnline,
        isStale,
        trackingStatus: location.trackingStatus,
        lastSeen: location.timestamp
      }
    });
  } catch (error) {
    console.error('Error getting location status:', error);
    res.status(500).json({ message: 'Server error getting location status' });
  }
};

module.exports = {
  updateLocation,
  stopTracking,
  getLiveLocations,
  getLocationHistory,
  getCurrentLocation,
  getMyLocation,
  getLocationStatus,
  getEmployeesForTracking,
  calculateDistance,
  FRESHNESS_THRESHOLD_MS
};
