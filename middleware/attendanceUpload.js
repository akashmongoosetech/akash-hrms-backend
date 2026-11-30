const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const cloudinary = require('cloudinary').v2;

// Selfie uploads are deliberately kept separate from the generic upload
// middleware: they are smaller, images-only, and are validated again by the
// controller (magic-byte sniffing) before an attendance record is written.
// Selfies are kept outside the publicly served `uploads` directory and are only
// reachable through the authenticated /api/attendance/:id/selfie/:type endpoint.
//
// When Cloudinary credentials are present, selfies are uploaded to Cloudinary
// (durable object storage) and the permanent `secure_url` is stored on the
// attendance record. Otherwise they fall back to the local `attendance-uploads/`
// directory (ephemeral disk - only for local development).
const UPLOAD_DIR = path.join(__dirname, '../attendance-uploads');
const MAX_SELFIE_SIZE = 5 * 1024 * 1024; // 5 MB

if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

const ALLOWED_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

let storage;

if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });

  storage = new CloudinaryStorage({
    cloudinary: cloudinary,
    params: {
      folder: 'hrms-attendance-selfies',
      resource_type: 'image',
      allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
      // `file.path` will be set to the permanent Cloudinary secure_url.
    },
  });
} else {
  // Ephemeral local disk fallback (development only).
  storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
      const employee = req.user && req.user._id ? String(req.user._id) : 'unknown';
      const kind = String(req.originalUrl || '').includes('out') ? 'out' : 'in';
      const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
      const ext = path.extname(file.originalname || '').toLowerCase() || '.jpg';
      const safeExt = ['.jpg', '.jpeg', '.png', '.webp'].includes(ext) ? ext : '.jpg';
      cb(null, `selfie-${kind}-${employee}-${unique}${safeExt}`);
    },
  });
}

const fileFilter = (req, file, cb) => {
  if (ALLOWED_IMAGE_TYPES.has(String(file.mimetype).toLowerCase())) {
    return cb(null, true);
  }
  return cb(new Error(`Unsupported file type: ${file.mimetype}`));
};

const attendanceUpload = multer({
  storage,
  fileFilter,
  limits: { fileSize: MAX_SELFIE_SIZE, files: 1 },
});

attendanceUpload.MAX_SELFIE_SIZE = MAX_SELFIE_SIZE;
attendanceUpload.UPLOAD_DIR = UPLOAD_DIR;

module.exports = attendanceUpload;
