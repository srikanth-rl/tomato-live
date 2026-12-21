const env = process.env;

const num = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(n) ? n : fallback;
};

export const config = {
  port: num(env.PORT, 3000),
  host: env.HOST ?? '0.0.0.0',
  logLevel: env.LOG_LEVEL ?? 'info',
  databaseUrl: env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5433/tomato',
  databaseSsl: env.DATABASE_SSL === 'true',
  redisUrl: env.REDIS_URL ?? 'redis://localhost:6380',
  jwtSecret: env.JWT_SECRET ?? 'dev-only-secret',
  webhookSecret: env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  webhookToleranceSec: num(env.WEBHOOK_TOLERANCE_SEC, 300),
  evalEnabled: env.EVAL_ENABLED === 'true',
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,
  runWorkers: env.RUN_WORKERS !== 'false',
  rateLimit: {
    enabled: env.RATE_LIMIT_ENABLED !== 'false',
    perMinute: num(env.RATE_LIMIT_PER_MIN, 1200),
  },
  dispatch: {
    radiiKm: (env.DISPATCH_RADII_KM ?? '3,6,10').split(',').map(Number),
    offerTtlSec: num(env.OFFER_TTL_SEC, 30),
    concurrency: num(env.DISPATCH_CONCURRENCY, 16),
    retryMs: num(env.DISPATCH_RETRY_MS, 2000),
    reofferAfterSec: num(env.REOFFER_AFTER_SEC, 180),
  },
  riderOfflineSec: num(env.RIDER_OFFLINE_SEC, 60),
  cityKmph: num(env.CITY_SPEED_KMPH, 20),
  anthropicModel: env.ANTHROPIC_MODEL ?? 'claude-opus-5-5',
  aiEnabled: Boolean(env.ANTHROPIC_API_KEY) && env.AI_PROVIDER !== 'rules',
};
