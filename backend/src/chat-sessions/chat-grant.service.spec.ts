import type { ConfigService } from '@nestjs/config';
import { createHmac } from 'crypto';
import { ChatGrantService } from './chat-grant.service';

const SECRET = 'chat-grant-secret-for-unit-tests-0123456789';
const make = (secret = SECRET, ttl = 3600) =>
  new ChatGrantService({
    get: (k: string) => ({ CHAT_GRANT_SECRET: secret, CHAT_GRANT_TTL_SECONDS: ttl })[k],
  } as unknown as ConfigService<never, true>);

const forge = (payload: object, secret = SECRET) => {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.${createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')}`;
};

describe('ChatGrantService', () => {
  const svc = make();
  const now = Date.now();

  it('signs {scope, sub, sessionId?, exp ≈ ttl} and verifies it', () => {
    const { grant, expiresAt } = svc.sign({ sub: 'u1', sessionId: 's1' }, now);
    const claims = svc.verify(grant, now);
    expect(claims).toMatchObject({ scope: 'chat:upsert', sub: 'u1', sessionId: 's1' });
    expect(claims!.exp - claims!.iat).toBe(3600);
    expect(new Date(expiresAt).getTime()).toBe(claims!.exp * 1000);
    expect(svc.verify(svc.sign({ sub: 'u1' }, now).grant, now)).not.toHaveProperty('sessionId');
  });

  it('rejects expired, forged, wrong-scope, alg-none and malformed tokens', () => {
    const { grant } = svc.sign({ sub: 'u1' }, now);
    expect(svc.verify(grant, now + 3601 * 1000)).toBeNull();
    expect(make('another-secret-another-secret-another-secret').verify(grant, now)).toBeNull();
    const exp = Math.floor(now / 1000) + 60;
    expect(svc.verify(forge({ scope: 'chat:read', sub: 'u1', exp }), now)).toBeNull();
    expect(svc.verify(forge({ scope: 'chat:upsert', sub: 'u1', exp }), now)).not.toBeNull();
    const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${grant.split('.')[1]}.`;
    expect(svc.verify(none, now)).toBeNull();
    expect(svc.verify('a.b', now)).toBeNull();
    expect(svc.verify('x.y.z', now)).toBeNull();
  });
});
