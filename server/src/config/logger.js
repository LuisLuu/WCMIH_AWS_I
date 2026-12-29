import { randomUUID } from 'node:crypto';
import pino from 'pino';
import pinoHttp from 'pino-http';

const SENSITIVE_TEXT_PATTERNS = [
  [/AIza[0-9A-Za-z_-]{8,}/g, '[REDACTED_API_KEY]'],
  [/gsk_[0-9A-Za-z_-]{8,}/g, '[REDACTED_API_KEY]'],
  [/sk-(?:or-v1-|proj-)?[0-9A-Za-z_-]{8,}/g, '[REDACTED_API_KEY]'],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  [/([?&](?:key|api_key|apikey|token)=)[^&\s'"]+/gi, '$1[REDACTED]'],
];

export const LOG_REDACT_PATHS = Object.freeze([
  'authorization',
  'cookie',
  'apiKey',
  'api_key',
  'password',
  'password_hash',
  'secret',
  'access_token',
  'refresh_token',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  '*.authorization',
  '*.cookie',
  '*.apiKey',
  '*.api_key',
  '*.password',
  '*.password_hash',
  '*.secret',
  '*.access_token',
  '*.refresh_token',
]);

export function redactSensitiveText(raw) {
  if (raw === undefined || raw === null) return '';
  let text = String(raw);
  for (const [pattern, replacement] of SENSITIVE_TEXT_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

function sanitizeValue(value, depth = 0, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return redactSensitiveText(value);
  }
  if (!value || typeof value !== 'object' || depth >= 4) {
    return value;
  }
  if (value instanceof Error) {
    return serializeError(value, depth + 1, seen);
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1, seen));
  }

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = sanitizeValue(val, depth + 1, seen);
  }
  return out;
}

export function serializeError(err, depth = 0, seen = new WeakSet()) {
  if (!err || typeof err !== 'object') {
    return { message: redactSensitiveText(err) };
  }
  if (seen.has(err)) {
    return { type: err.name || 'Error', message: '[Circular]' };
  }
  seen.add(err);

  const status = Number(err.status ?? err.statusCode ?? err.response?.status);
  const serialized = {
    type: err.name || 'Error',
    message: redactSensitiveText(err.message || String(err)),
  };

  if (err.code !== undefined && err.code !== null && err.code !== '') {
    serialized.code = String(err.code);
  }
  if (Number.isFinite(status)) {
    serialized.status = status;
  }
  if (typeof err.stack === 'string' && depth === 0) {
    serialized.stack = redactSensitiveText(err.stack);
  }
  if (err.cause && depth < 3) {
    serialized.cause =
      err.cause instanceof Error
        ? serializeError(err.cause, depth + 1, seen)
        : sanitizeValue(err.cause, depth + 1, seen);
  }

  return serialized;
}

function createDefaultDestination() {
  return {
    write(chunk) {
      const line = typeof chunk === 'string' ? chunk : String(chunk);
      if (/^\{"level":"(?:error|fatal)"/.test(line)) {
        console.error(line.replace(/\r?\n$/, ''));
      } else {
        process.stdout.write(line);
      }
    },
  };
}

export function createLogger(options = {}, destination = createDefaultDestination()) {
  const level = options.level || process.env.LOG_LEVEL || 'info';

  return pino(
    {
      level,
      base: {
        service: 'project-v-api',
      },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        level(label) {
          return { level: label };
        },
      },
      redact: {
        paths: [...LOG_REDACT_PATHS],
        censor: '[REDACTED]',
      },
      serializers: {
        err: (err) => serializeError(err),
        error: (err) => serializeError(err),
      },
      hooks: {
        logMethod(inputArgs, method) {
          if (inputArgs.length === 0) {
            return method.apply(this, inputArgs);
          }
          const sanitized = inputArgs.map((arg) => {
            if (typeof arg === 'string') {
              return redactSensitiveText(arg);
            }
            if (arg instanceof Error) {
              return serializeError(arg);
            }
            if (arg && typeof arg === 'object') {
              return sanitizeValue(arg);
            }
            return arg;
          });
          return method.apply(this, sanitized);
        },
      },
      ...options,
    },
    destination
  );
}

export const logger = createLogger();

function sanitizeRequestId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (!/^[A-Za-z0-9._:-]+$/.test(trimmed)) return null;
  return trimmed;
}

export function createHttpLogger(baseLogger = logger) {
  return pinoHttp({
    logger: baseLogger,
    genReqId(req, res) {
      const incoming = sanitizeRequestId(req.headers?.['x-request-id']);
      const id = incoming || randomUUID();
      res.setHeader('X-Request-Id', id);
      return id;
    },
    customLogLevel(_req, res, err) {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: redactSensitiveText(req.url),
          remoteAddress: req.remoteAddress,
          headers: {
            'user-agent': req.headers?.['user-agent'],
            'x-request-id': req.headers?.['x-request-id'],
            authorization: req.headers?.authorization,
            cookie: req.headers?.cookie,
            'x-api-key': req.headers?.['x-api-key'],
          },
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  });
}

export default logger;
