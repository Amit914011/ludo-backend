const SENSITIVE_KEYS = new Set([
  'authorization',
  'cookie',
  'cookies',
  'token',
  'accesstoken',
  'refreshtoken',
  'password',
  'passwordhash',
  'email',
  'totpsecret',
  'csrftoken',
  'secret',
]);

export function redactValue(val) {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) return val.map(redactValue);
  if (typeof val !== 'object') return val;
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (SENSITIVE_KEYS.has(k.toLowerCase())) {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object') {
      out[k] = redactValue(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export const logger = {
  info(msg, meta = {}) {
    console.log(JSON.stringify({ level: 'info', msg, ...redactValue(meta), ts: new Date().toISOString() }));
  },
  warn(msg, meta = {}) {
    console.warn(JSON.stringify({ level: 'warn', msg, ...redactValue(meta), ts: new Date().toISOString() }));
  },
  error(msg, meta = {}) {
    console.error(JSON.stringify({ level: 'error', msg, ...redactValue(meta), ts: new Date().toISOString() }));
  },
};
