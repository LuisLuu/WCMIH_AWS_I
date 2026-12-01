import jwt from 'jsonwebtoken';

export const AUTH_COOKIE_NAME = 'pv_token';

function getCookieValue(cookieHeader, targetName) {
  if (!cookieHeader) return null;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const name = pair.slice(0, idx).trim();
    if (name === targetName) {
      const rawValue = pair.slice(idx + 1).trim();
      try {
        return decodeURIComponent(rawValue);
      } catch {
        return rawValue;
      }
    }
  }
  return null;
}

function verifyToken(req, res, next) {
  const cookieToken = getCookieValue(req.headers.cookie, AUTH_COOKIE_NAME);
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : null;

  const token = cookieToken || bearerToken;

  if (!token) {
    return res.status(401).json({ error: 'Token required' });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET, {
      algorithms: ['HS256'],
      issuer: 'project-v',
      audience: 'project-v-api',
    });

    if (!decoded.sub) {
      return res.status(401).json({ error: 'Invalid token' });
    }

    req.user = { sub: decoded.sub };
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

export default verifyToken;