/**
 * Minimal in-process sliding-window rate limiter for HTTP routes.
 *
 * The codebase already uses the same approach for socket events
 * (`allowEvent` in server.js) and intentionally avoids a new dependency.
 *
 * Scope: one bucket per (limiter name + client key). The key defaults to the
 * authenticated user id, so a single abusive client cannot exhaust somebody
 * else's allowance.
 *
 * NOTE: state is per process. That is the correct behaviour for the single
 * Node process this application runs as; a multi-process deployment would need
 * a shared store (e.g. Redis) instead.
 */

const buckets = new Map();

// Hard cap so an unbounded key space (e.g. spoofed IPs) cannot grow memory.
const MAX_BUCKETS = 50000;

const prune = (now, windowMs) => {
  if (buckets.size <= MAX_BUCKETS) return;
  for (const [key, bucket] of buckets) {
    if (now - bucket.start >= windowMs) buckets.delete(key);
    if (buckets.size <= MAX_BUCKETS) break;
  }
};

/**
 * @param {object} options
 * @param {string} options.name      Limiter identity (separate counters per route).
 * @param {number} options.max       Allowed requests per window.
 * @param {number} options.windowMs  Window length in milliseconds.
 * @param {(req) => string} [options.key] Client key (defaults to user id / IP).
 */
const rateLimit = ({ name, max, windowMs, key } = {}) => {
  const limiterName = name || 'default';
  const limit = Number.isFinite(max) ? max : 60;
  const window = Number.isFinite(windowMs) ? windowMs : 60 * 1000;
  const keyFn =
    key ||
    ((req) => (req.user && req.user._id ? String(req.user._id) : req.ip || 'anonymous'));

  return (req, res, next) => {
    const now = Date.now();
    const bucketKey = `${limiterName}:${keyFn(req)}`;

    prune(now, window);

    let bucket = buckets.get(bucketKey);
    if (!bucket || now - bucket.start >= window) {
      bucket = { start: now, count: 0 };
      buckets.set(bucketKey, bucket);
    }

    bucket.count += 1;

    // Expose the remaining allowance so clients can back off politely.
    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - bucket.count)));

    if (bucket.count > limit) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.start + window - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        message: 'Too many location requests. Please slow down and try again shortly.',
        retryAfterSeconds,
      });
    }

    return next();
  };
};

/** Test/utility helper: drop all counters. */
const resetRateLimits = () => buckets.clear();

module.exports = rateLimit;
module.exports.resetRateLimits = resetRateLimits;
