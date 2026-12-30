export function createRateLimiter({
  windowMs = 15 * 60 * 1000,
  max = 30,
  message = 'Too many requests. Please try again later.',
} = {}) {
  const hits = new Map();

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (entry.resetAt <= now) {
        hits.delete(key);
      }
    }
  }, Math.min(windowMs, 5 * 60 * 1000));

  cleanup.unref?.();

  return function rateLimitMiddleware(req, res, next) {
  if (
  process.env.NODE_ENV !== 'production' &&
  process.env.DISABLE_RATE_LIMIT === 'true'
) {
  return next();
}

    const now = Date.now();
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const routePattern =
      typeof req.route?.path === 'string' ? req.route.path : req.path;
    const key = `${req.baseUrl}${routePattern}:${clientIp}`;

    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }

    entry.count += 1;

    const remaining = Math.max(0, max - entry.count);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (entry.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: message,
        retryAfterSeconds: retryAfterSec,
      });
    }

    return next();
  };
}
