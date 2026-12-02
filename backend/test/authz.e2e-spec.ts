// AC 14: authorization matrix e2e, driven entirely by src/common/authz/matrix.ts.
// For every AUTHZ_ROUTES row and every principal (anon/member/editor/admin):
//   allowed  -> neither 401 nor 403 (and the route exists: no Nest "Cannot METHOD" 404);
//   anon     -> 401 when not allowed;  signed-in role -> 403 when not allowed.
// every `:param` is a random uuid and bodies are empty/invalid, so allowed calls end in 2xx/400/404/409
// without touching fixture data. Rows for other modules are appended to matrix.ts by their owners.
import { randomUUID } from 'crypto';
import { AUTHZ_ROUTES, type AuthzRoute, isAllowed, PRINCIPALS } from '../src/common/authz/matrix';
import { ChatSessionsController } from '../src/chat-sessions/chat-sessions.controller';
import { EventsController } from '../src/events/events.controller';
import { GenealogyController } from '../src/genealogy/genealogy.controller';
import { LoginHistoryController } from '../src/login-history/login-history.controller';
import { PersonsController } from '../src/persons/persons.controller';
import { PublicController } from '../src/public/public.controller';
import { RelationshipsController } from '../src/relationships/relationships.controller';
import { UsersController } from '../src/users/users.controller';
import { listRoutes } from './ai-reload-coverage.helper';
import { bootDomainApp, dbEnabled, type DomainApp, send } from './domain-e2e.helper';

if (!dbEnabled) console.warn('[authz.e2e] skipped: DATABASE_URL_TEST not set (or SKIP_DB_TESTS=1)');

/** Controllers whose every route must have a matrix row (US-006 part A). */
const COVERED_CONTROLLERS = [
  UsersController,
  PersonsController,
  RelationshipsController,
  GenealogyController,
  EventsController,
  PublicController,
  LoginHistoryController,
  ChatSessionsController,
];

const label = (r: AuthzRoute) => `${r.method} ${r.path}`;

(dbEnabled ? describe : describe.skip)('authz matrix (AC 14)', () => {
  let d: DomainApp;

  beforeAll(async () => {
    d = await bootDomainApp();
  });

  afterAll(async () => {
    if (!d) return;
    await d.cleanupSessions();
    await d.app.close();
  });

  it('every route of the covered controllers has a matrix row', () => {
    const inMatrix = new Set(AUTHZ_ROUTES.map((r) => `${r.method} ${r.path.split('?')[0]}`));
    const missing = listRoutes(d.app)
      .filter((r) => COVERED_CONTROLLERS.includes(r.controller as (typeof COVERED_CONTROLLERS)[number]))
      .map((r) => `${r.method} ${r.path}`)
      .filter((k) => !inMatrix.has(k));
    expect(missing).toEqual([]);
  });

  const cases = AUTHZ_ROUTES.flatMap((route) => PRINCIPALS.map((who) => [label(route), who, route] as const));

  it.each(cases)('%s as %s', async (_l, who, route) => {
    const url = '/v1' + route.path.replace(/:[A-Za-z]+/g, randomUUID());
    const r = await send(d, route.method, url, who, route.body);
    if (isAllowed(route.key, who)) {
      expect([401, 403]).not.toContain(r.status);
      expect(String(r.body?.message ?? '')).not.toMatch(/^Cannot (GET|POST|PUT|PATCH|DELETE)/);
      expect(r.status).toBeLessThan(500);
    } else {
      expect(r.status).toBe(who === 'anon' ? 401 : 403);
    }
  });
});
