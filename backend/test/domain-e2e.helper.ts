// Shared bootstrap for the US-006 domain e2e suites (users, persons, events, authz) against
// giapha_test (db:seed-test fixtures). Sessions are minted through AuthService.createSession, the
// same path every login uses, so editors (who have no login route of their own) are covered too.
import type { INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import * as dotenv from 'dotenv';
import * as path from 'path';
import request from 'supertest';
import type { Principal } from '../src/common/authz/matrix';
import type { PrismaService } from '../src/prisma/prisma.service';

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });
export const dbEnabled = !!process.env.DATABASE_URL_TEST && process.env.SKIP_DB_TESTS !== '1';

export const FX = {
  admin: '00000000-0000-4000-8000-000000000001',
  editor: '00000000-0000-4000-8000-000000000002',
  member: '00000000-0000-4000-8000-000000000003',
} as const;

export interface DomainApp {
  app: INestApplication;
  prisma: PrismaService;
  http: () => ReturnType<typeof request>;
  /** Cookie header for a fresh session of the given fixture principal ('' for anon). */
  cookie: (who: Principal) => Promise<string>;
  /** Cookie header for a fresh session of any user id. */
  cookieFor: (userId: string) => Promise<string>;
  /** Deletes only the refresh-token families this suite minted (other suites keep their sessions). */
  cleanupSessions: () => Promise<void>;
}

export async function bootDomainApp(): Promise<DomainApp> {
  process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
  process.env.OTP_CODE_SALT = process.env.OTP_CODE_SALT || 'giapha-test-otp-salt';
  process.env.OTP_GATEWAY_MODE = 'stub';
  process.env.AI_RELOAD_ENABLED = 'false';
  process.env.COOKIE_SECURE = 'false';
  process.env.MEDIA_DRIVER = 'fake';

  const { Test } = await import('@nestjs/testing');
  const { ValidationPipe } = await import('@nestjs/common');
  const { AppModule } = await import('../src/app.module');
  const { PrismaService } = await import('../src/prisma/prisma.service');
  const { AuthService } = await import('../src/auth/auth.service');
  const { TokenService } = await import('../src/auth/token.service');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication({ logger: ['error'] });
  app.setGlobalPrefix('v1');
  app.use(cookieParser());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();

  const prisma = app.get(PrismaService);
  const auth = app.get(AuthService);
  const sids = new Set<string>();
  const tokens = app.get(TokenService);
  const cookieFor = async (userId: string) => {
    const profile = await prisma.profiles.findUniqueOrThrow({ where: { id: userId } });
    const s = await auth.createSession(profile, { traceId: 'e2e', ip: '127.0.0.1' }, 'password');
    const sid = tokens.verifyAccess(s.accessToken)?.sid;
    if (sid) sids.add(sid);
    return `gp_at=${s.accessToken}`;
  };
  const cleanupSessions = async () => {
    await prisma.refresh_tokens.deleteMany({ where: { family_id: { in: [...sids] } } });
    sids.clear();
  };
  const cookie = async (who: Principal) => (who === 'anon' ? '' : cookieFor(FX[who]));
  return { app, prisma, http: () => request(app.getHttpServer()), cookie, cookieFor, cleanupSessions };
}

const PRINCIPAL_NAMES: readonly string[] = ['anon', 'member', 'editor', 'admin'];

/**
 * Sends `method path` with a JSON body as `as`: a fixture principal (a fresh session is minted
 * per request, so suites sharing giapha_test that revoke sessions cannot break us) or a raw
 * Cookie header.
 */
export async function send(
  d: DomainApp,
  method: string,
  url: string,
  as: Principal | string,
  body?: unknown,
): Promise<request.Response> {
  const cookie = PRINCIPAL_NAMES.includes(as) ? await d.cookie(as as Principal) : as;
  const agent = d.http();
  const m = method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
  let req = agent[m](url);
  if (cookie) req = req.set('Cookie', cookie);
  return body === undefined ? req : req.send(body as object);
}
