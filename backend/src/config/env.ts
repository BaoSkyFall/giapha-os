import { z } from 'zod';

const bool = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url(),
  DATABASE_URL_RAW: z.string().url().optional(),
  DATABASE_URL_TEST: z.string().url().optional(),
  FRONTEND_ORIGIN: z.string().url().default('http://localhost:3002'),

  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TTL_DAYS: z.coerce.number().int().positive().default(30),
  REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().nonnegative().default(30),
  COOKIE_SECURE: bool,
  CHAT_GRANT_SECRET: z.string().min(32),
  CHAT_GRANT_TTL_SECONDS: z.coerce.number().int().positive().default(3600),

  OTP_CODE_SALT: z.string().min(1),
  RESET_GRANT_PEPPER: z.string().optional(),

  AI_SNAPSHOT_SERVICE_KEY: z.string().optional(),
  AI_SERVICE_URL: z.string().url().default('http://localhost:5000'),
  AI_ADMIN_API_KEY: z.string().optional(),
  AI_RELOAD_DEBOUNCE_MS: z.coerce.number().int().nonnegative().default(30000),
  AI_RELOAD_MAX_WAIT_MS: z.coerce.number().int().nonnegative().default(120000),
  AI_RELOAD_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /** exact: sequential scan, exact top-k (default); hnsw: use the HNSW index (approximate) */
  AI_VECTOR_SEARCH_MODE: z.enum(['exact', 'hnsw']).default('exact'),
  AI_DOCUMENTS_BODY_LIMIT: z.string().default('64mb'),

  OTP_GATEWAY_MODE: z.enum(['stub', 'live']).default('stub'),
  OTP_GATEWAY_API_KEY: z.string().optional(),
  SPEEDSMS_ACCESS_TOKEN: z.string().optional(),
  OTP_GATEWAY_REQUEST_URL: z
    .string()
    .url()
    .default('https://otp-gateway.viethomes-jp.workers.dev/v1/partner/otp/request'),
  OTP_GATEWAY_VERIFY_URL: z
    .string()
    .url()
    .default('https://otp-gateway.viethomes-jp.workers.dev/v1/partner/otp/verify'),
  /** stub mode only: the code the fake gateway accepts */
  OTP_STUB_CODE: z.string().regex(/^\d{6}$/).default('123456'),
  CLOUDINARY_URL: z.string().optional(),
  MEDIA_DRIVER: z.enum(['cloudinary', 'fake']).default('fake'),

  /**
   * Shared secret the Vercel frontend sends as x-giapha-edge-secret; only then is
   * x-giapha-client-ip trusted as the client IP. Optional in dev, required (>= 32) in production.
   */
  EDGE_SHARED_SECRET: z.string().optional(),
  /** Express 'trust proxy' (proxy-addr syntax): hops whose X-Forwarded-For sets req.ip. */
  TRUST_PROXY: z.string().default('loopback'),
});

export type Env = z.infer<typeof envSchema>;

const envSchemaChecked = envSchema.superRefine((env, ctx) => {
  if (env.NODE_ENV === 'production' && (env.EDGE_SHARED_SECRET ?? '').length < 32) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['EDGE_SHARED_SECRET'],
      message: 'required (at least 32 characters) when NODE_ENV=production',
    });
  }
});

export function validateEnv(config: Record<string, unknown>): Env {
  const parsed = envSchemaChecked.safeParse(config);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid backend environment:\n${issues}`);
  }
  return parsed.data;
}
