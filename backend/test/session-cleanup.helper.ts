// Session bookkeeping for suites sharing giapha_test: revoke ONLY the refresh-token families this
// suite minted (by `sid`), so concurrently running suites keep their own sessions alive.
import type { Principal } from '../src/common/authz/matrix';
import type { DomainApp } from './domain-e2e.helper';

const sidOf = (cookie: string): string | null => {
  const jwt = cookie.replace(/^gp_at=/, '');
  try {
    return (JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')) as { sid?: string }).sid ?? null;
  } catch {
    return null;
  }
};

export function trackedSessions(d: () => DomainApp) {
  const sids = new Set<string>();
  return {
    async cookie(who: Principal): Promise<string> {
      const c = await d().cookie(who);
      const sid = sidOf(c);
      if (sid) sids.add(sid);
      return c;
    },
    async cleanup(): Promise<void> {
      if (sids.size === 0) return;
      await d().prisma.refresh_tokens.deleteMany({ where: { family_id: { in: [...sids] } } });
      sids.clear();
    },
  };
}
