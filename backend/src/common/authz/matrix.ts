import { applyDecorators } from '@nestjs/common';
import type { UserRole } from '../auth-user';
import { Public } from '../decorators/public.decorator';
import { Roles } from '../decorators/roles.decorator';

/**
 * Authorization matrix (plan §4): the single source of truth for controllers (`@Authz(key)`)
 * and for test/authz.e2e-spec.ts (`AUTHZ_ROUTES`). Owner rules (own chat sessions / requests,
 * foreign → 404) are enforced in services; this table only decides who may call a route.
 */
export type Principal = 'anon' | UserRole;
export const PRINCIPALS: readonly Principal[] = ['anon', 'member', 'editor', 'admin'];

const ANY: readonly Principal[] = ['anon', 'member', 'editor', 'admin'];
const SIGNED_IN: readonly Principal[] = ['member', 'editor', 'admin'];
const EDITORS: readonly Principal[] = ['editor', 'admin'];
const ADMINS: readonly Principal[] = ['admin'];

export const AUTHZ = {
  // persons, relationships, custom_events — read: R for every signed-in role
  'persons.read': SIGNED_IN,
  'relationships.read': SIGNED_IN,
  'events.read': SIGNED_IN,
  // persons, person_details_private, relationships, custom_events — write: editor/admin CRUD
  'persons.write': EDITORS,
  'relationships.write': EDITORS,
  'events.write': EDITORS,
  // person_details_private — read: editor/admin
  'persons.private.read': EDITORS,
  // users (list/role/active/create/delete/reset): admin only
  'users.admin': ADMINS,
  // public landing/events façade: anonymous
  'public.read': ANY,
  // ---- part B (3d–3g)
  // published blog + taxonomy + view counter: anonymous
  'blog.read': ANY,
  // blog management (drafts, CRUD, tags, blog stats): editor/admin
  'blog.write': EDITORS,
  // additional_data_requests — create / read own (foreign → 404 in the service)
  'dataRequests.own': SIGNED_IN,
  // additional_data_requests — read all / approve / reject
  'dataRequests.review': EDITORS,
  // data import/export, approval-SMS test: admin only
  'admin.data': ADMINS,
  // chat_sessions: own only (foreign → 404 in the service; anon has no persistence)
  'chatSessions.own': SIGNED_IN,
  // dashboard family stats: every signed-in role
  'stats.read': SIGNED_IN,
  // admin AI chat history (every member's chat_sessions: read + hard delete) and chat stats
  'chatHistory.admin': ADMINS,
  // admin login history: every login attempt + session revoke / lock actions
  'loginHistory.admin': ADMINS,
} as const satisfies Record<string, readonly Principal[]>;

export type AuthzKey = keyof typeof AUTHZ;

export const isAllowed = (key: AuthzKey, who: Principal): boolean =>
  (AUTHZ[key] as readonly Principal[]).includes(who);

/** Applies the matrix row to a route: `@Public()` when anon may call it, else `@Roles(...)`. */
export function Authz(key: AuthzKey): MethodDecorator & ClassDecorator {
  const allowed = AUTHZ[key] as readonly Principal[];
  if (allowed.includes('anon')) return applyDecorators(Public());
  return applyDecorators(Roles(...(allowed as UserRole[])));
}

export interface AuthzRoute {
  key: AuthzKey;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** path under /v1; every `:param` is replaced by a random (non-existent) uuid in the e2e */
  path: string;
  /** body sent by the e2e: chosen so an allowed caller gets a 2xx/400/404 without side effects */
  body?: Record<string, unknown>;
}

/** Every guarded route, checked by test/authz.e2e-spec.ts for anon/member/editor/admin. */
export const AUTHZ_ROUTES: AuthzRoute[] = [
  // ---- users (3a)
  { key: 'users.admin', method: 'GET', path: '/users' },
  { key: 'users.admin', method: 'POST', path: '/users/phone', body: {} },
  { key: 'users.admin', method: 'PATCH', path: '/users/:id/role', body: { role: 'member' } },
  { key: 'users.admin', method: 'PATCH', path: '/users/:id/active', body: { is_active: true } },
  { key: 'users.admin', method: 'POST', path: '/users/:id/reset-password' },
  { key: 'users.admin', method: 'DELETE', path: '/users/:id' },
  // ---- persons (3b)
  { key: 'persons.read', method: 'GET', path: '/persons?page=1' },
  { key: 'persons.read', method: 'GET', path: '/persons?all=1' },
  { key: 'persons.read', method: 'GET', path: '/persons/search?q=pham' },
  { key: 'persons.read', method: 'GET', path: '/persons/lookup?q=pham' },
  { key: 'persons.read', method: 'GET', path: '/persons/:id' },
  { key: 'persons.private.read', method: 'GET', path: '/persons/:id/private' },
  { key: 'persons.write', method: 'POST', path: '/persons', body: {} },
  { key: 'persons.write', method: 'PATCH', path: '/persons/:id', body: {} },
  { key: 'persons.write', method: 'DELETE', path: '/persons/:id' },
  { key: 'persons.write', method: 'PUT', path: '/persons/:id/private', body: {} },
  { key: 'persons.write', method: 'PATCH', path: '/persons/bulk', body: { updates: [] } },
  { key: 'persons.write', method: 'POST', path: '/persons/:id/sync-family' },
  { key: 'persons.write', method: 'POST', path: '/persons/:id/children', body: { children: [] } },
  { key: 'persons.write', method: 'POST', path: '/persons/:id/spouse', body: {} },
  // ---- relationships (3b)
  { key: 'relationships.read', method: 'GET', path: '/relationships' },
  { key: 'relationships.read', method: 'GET', path: '/persons/:id/relationships' },
  { key: 'relationships.write', method: 'POST', path: '/relationships', body: {} },
  { key: 'relationships.write', method: 'DELETE', path: '/relationships/:id' },
  // ---- genealogy (3b)
  { key: 'persons.read', method: 'GET', path: '/genealogy/graph' },
  // ---- custom events (3c)
  { key: 'events.read', method: 'GET', path: '/events' },
  { key: 'events.write', method: 'POST', path: '/events', body: {} },
  { key: 'events.write', method: 'PATCH', path: '/events/:id', body: {} },
  { key: 'events.write', method: 'DELETE', path: '/events/:id' },
  // ---- public façade (3c)
  { key: 'public.read', method: 'GET', path: '/public/landing' },
  { key: 'public.read', method: 'GET', path: '/public/events' },
  // ---- blog (3d)
  { key: 'blog.read', method: 'GET', path: '/blog' },
  { key: 'blog.read', method: 'GET', path: '/blog/categories' },
  { key: 'blog.read', method: 'GET', path: '/blog/tags' },
  { key: 'blog.read', method: 'GET', path: '/blog/related?postId=:id' },
  { key: 'blog.read', method: 'GET', path: '/blog/slug/no-such-post' },
  { key: 'blog.read', method: 'POST', path: '/blog/:id/views' },
  { key: 'blog.write', method: 'GET', path: '/blog/admin' },
  { key: 'blog.write', method: 'GET', path: '/blog/admin/:id' },
  { key: 'blog.write', method: 'POST', path: '/blog', body: {} },
  { key: 'blog.write', method: 'PUT', path: '/blog/:id', body: {} },
  { key: 'blog.write', method: 'DELETE', path: '/blog/:id' },
  { key: 'blog.write', method: 'POST', path: '/blog/tags', body: {} },
  { key: 'blog.write', method: 'GET', path: '/stats/blog' },
  // ---- additional data requests (3e)
  { key: 'dataRequests.own', method: 'POST', path: '/data-requests', body: {} },
  { key: 'dataRequests.own', method: 'GET', path: '/data-requests' },
  { key: 'dataRequests.own', method: 'GET', path: '/data-requests/:id' },
  { key: 'dataRequests.review', method: 'POST', path: '/data-requests/:id/approve', body: {} },
  { key: 'dataRequests.review', method: 'POST', path: '/data-requests/:id/reject', body: {} },
  { key: 'admin.data', method: 'POST', path: '/data-requests/sms-test' },
  // ---- data transfer (3f)
  { key: 'admin.data', method: 'GET', path: '/data-transfer/export?root=:id' },
  { key: 'admin.data', method: 'POST', path: '/data-transfer/import', body: {} },
  // ---- chat sessions (3g; /internal/chat-sessions is grant-only, see chat-sessions.e2e-spec.ts)
  { key: 'chatSessions.own', method: 'GET', path: '/chat-sessions' },
  { key: 'chatSessions.own', method: 'GET', path: '/chat-sessions/:id' },
  { key: 'chatSessions.own', method: 'GET', path: '/chat-sessions?q=pham&archived=true' },
  { key: 'chatSessions.own', method: 'PATCH', path: '/chat-sessions/:id', body: {} },
  { key: 'chatSessions.own', method: 'DELETE', path: '/chat-sessions/:id' },
  { key: 'chatSessions.own', method: 'POST', path: '/chat-sessions', body: { messages: 'not-an-array' } },
  { key: 'chatSessions.own', method: 'POST', path: '/chat-sessions/grant', body: {} },
  // ---- stats (3g)
  { key: 'stats.read', method: 'GET', path: '/stats/family' },
  // ---- admin chat history + stats
  { key: 'chatHistory.admin', method: 'GET', path: '/admin/chat-history/members?limit=1' },
  { key: 'chatHistory.admin', method: 'GET', path: '/admin/chat-history/members/:id/sessions' },
  { key: 'chatHistory.admin', method: 'GET', path: '/admin/chat-history/sessions/:id' },
  { key: 'chatHistory.admin', method: 'DELETE', path: '/admin/chat-history/sessions/:id' },
  { key: 'chatHistory.admin', method: 'GET', path: '/admin/chat-history/stats?days=7' },
  // ---- admin login history (real param names: the coverage check compares them with Nest paths)
  { key: 'loginHistory.admin', method: 'GET', path: '/admin/login-history/events?limit=1' },
  { key: 'loginHistory.admin', method: 'GET', path: '/admin/login-history/users/:userId' },
  { key: 'loginHistory.admin', method: 'POST', path: '/admin/login-history/users/:userId/sessions/:familyId/revoke' },
  { key: 'loginHistory.admin', method: 'POST', path: '/admin/login-history/users/:userId/sessions/revoke-all' },
  { key: 'loginHistory.admin', method: 'POST', path: '/admin/login-history/users/:userId/lock' },
  { key: 'loginHistory.admin', method: 'POST', path: '/admin/login-history/users/:userId/unlock' },
];
