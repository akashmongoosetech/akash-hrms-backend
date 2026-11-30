/**
 * One-time migration: promote existing local-disk attendance selfies to
 * Cloudinary (permanent storage) so they no longer depend on the ephemeral
 * server filesystem.
 *
 * Safe by design:
 *   - Only records whose selfie ref is a local filename (not an https URL) are
     touched.
 *   - The local source file is never deleted.
 *   - A record is updated only after its selfie has been successfully uploaded
     to Cloudinary and a permanent secure_url obtained.
 *   - Any failure for a single record is logged and skipped; it leaves the
     existing local ref intact.
 *
 * Usage:
 *   CLOUDINARY_CLOUD_NAME=... CLOUDINARY_API_KEY=... CLOUDINARY_API_SECRET=... \
 *   MONGO_URI=... node migrate-attendance-selfies.js
 */
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const cloudinary = require('cloudinary').v2;
const Attendance = require('./models/Attendance');

const UPLOAD_DIR = path.join(__dirname, 'attendance-uploads');

const hasCloudinary =
  Boolean(process.env.CLOUDINARY_CLOUD_NAME) &&
  Boolean(process.env.CLOUDINARY_API_KEY) &&
  Boolean(process.env.CLOUDINARY_API_SECRET);

if (hasCloudinary) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}

const isLocalRef = (ref) => {
  if (!ref || typeof ref !== 'string') return false;
  return !/^https?:\/\//i.test(ref);
};

const uploadLocalFile = async (filePath) => {
  const result = await cloudinary.uploader.upload(filePath, {
    folder: 'hrms-attendance-selfies',
    resource_type: 'image',
  });
  return result.secure_url;
};

const run = async () => {
  const mongoUri = process.env.MONGO_URI || 'mongodb://localhost:27017/hrms';
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 10000 });

  if (!hasCloudinary) {
    console.error('Cloudinary credentials not found. Nothing to migrate.');
    process.exit(0);
  }

  const records = await Attendance.find({
    $or: [
      { punchInSelfie: { $exists: true, $ne: null, $ne: '' } },
      { punchOutSelfie: { $exists: true, $ne: null, $ne: '' } },
    ],
  }).lean();

  let scanned = 0;
  let migrated = 0;
  let skipped = 0;

  for (const record of records) {
    scanned += 1;
    const updates = {};

    for (const field of ['punchInSelfie', 'punchOutSelfie']) {
      const ref = record[field];
      if (!isLocalRef(ref)) continue;

      const safeName = path.basename(ref);
      const absolute = path.join(UPLOAD_DIR, safeName);

      if (!fs.existsSync(absolute)) {
        console.warn(
          `[skip] ${record._id} ${field}: local file not found: ${absolute}`
        );
        skipped += 1;
        continue;
      }

      try {
        const secureUrl = await uploadLocalFile(absolute);
        updates[field] = secureUrl;
        console.log(
          `[migrated] ${record._id} ${field}: ${safeName} -> ${secureUrl}`
        );
        migrated += 1;
      } catch (err) {
        console.error(
          `[error] ${record._id} ${field}: ${err.message}; keeping local ref`
        );
        skipped += 1;
      }
    }

    if (Object.keys(updates).length > 0) {
      await Attendance.findByIdAndUpdate(record._id, { $set: updates });
    }
  }

  console.log(
    `Migration complete. scanned=${scanned} migrated=${migrated} skipped=${skipped}`
  );
  await mongoose.disconnect();
  process.exit(0);
};

run().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
