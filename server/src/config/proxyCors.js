const DEV_FALLBACK_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:5174',
];

export function normalizeOrigin(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin.toLowerCase();
    }
  } catch {
    // Fall back to string normalization for non-URL values
  }
  return trimmed.replace(/\/+$/, '').toLowerCase();
}

export function buildAllowedOrigins(env = process.env) {
  const isProd = env.NODE_ENV === 'production';
  const candidates = [env.CLIENT_URL, env.APP_URL];

  if (!isProd) {
    candidates.push(...DEV_FALLBACK_ORIGINS);
  }

  const seen = new Set();
  const origins = [];
  for (const candidate of candidates) {
    const normalized = normalizeOrigin(candidate);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      origins.push(normalized);
    }
  }

  return origins;
}

export function isOriginAllowed(origin, allowedOrigins) {
  if (!origin) return true;
  const normalized = normalizeOrigin(origin);
  return Boolean(normalized) && allowedOrigins.includes(normalized);
}

export function createCorsOptions(env = process.env) {
  const allowedOrigins = buildAllowedOrigins(env);
  return {
    origin: (origin, callback) => {
      if (isOriginAllowed(origin, allowedOrigins)) {
        callback(null, true);
      } else {
        callback(new Error('CORS_NOT_ALLOWED'));
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  };
}
