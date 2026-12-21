export function validateEnv(env = process.env) {
  if (!env.MONGODB_URI) {
    throw new Error('MONGODB_URI is missing in .env');
  }

  if (!env.JWT_SECRET || env.JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET must contain at least 32 characters');
  }

  const port = Number(env.PORT) || 5000;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('PORT must be a valid TCP port (1-65535)');
  }

  const redisConfigured = Boolean(env.REDIS_URL && env.REDIS_URL.trim());

  return {
    port,
    mongoUri: env.MONGODB_URI,
    jwtSecret: env.JWT_SECRET,
    redisUrl: redisConfigured ? env.REDIS_URL.trim() : null,
    scalingMode: redisConfigured ? 'redis-planned' : 'single-instance-memory',
  };
}
