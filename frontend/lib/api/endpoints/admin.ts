export const usersEndpoints = {
  list: "/users",
  createPhone: "/users/phone",
  role: (id: string) => `/users/${encodeURIComponent(id)}/role`,
  active: (id: string) => `/users/${encodeURIComponent(id)}/active`,
  resetPassword: (id: string) => `/users/${encodeURIComponent(id)}/reset-password`,
  one: (id: string) => `/users/${encodeURIComponent(id)}`,
} as const;

export const dataRequestsEndpoints = {
  list: "/data-requests",
  smsTest: "/data-requests/sms-test",
  one: (id: string) => `/data-requests/${encodeURIComponent(id)}`,
  approve: (id: string) => `/data-requests/${encodeURIComponent(id)}/approve`,
  reject: (id: string) => `/data-requests/${encodeURIComponent(id)}/reject`,
} as const;

export const dataTransferEndpoints = {
  export: "/data-transfer/export",
  import: "/data-transfer/import",
} as const;

export const chatSessionsEndpoints = {
  list: "/chat-sessions",
  grant: "/chat-sessions/grant",
  one: (id: string) => `/chat-sessions/${encodeURIComponent(id)}`,
  /** PATCH {title?, pinned?, archived?}. */
  patch: (id: string) => `/chat-sessions/${encodeURIComponent(id)}`,
  /** Server-to-server only (blocked at the Next rewrite); authorised by `Bearer <grant>`. */
  internal: "/internal/chat-sessions",
  /** Server-to-server only; `{id?, title?, op: "append"|"replace_last", messages: [user, assistant]}`. */
  append: "/internal/chat-sessions/append",
} as const;

export const healthEndpoints = {
  db: "/health/db",
} as const;

export const adminChatHistoryEndpoints = {
  members: "/admin/chat-history/members",
  memberSessions: (userId: string) =>
    `/admin/chat-history/members/${encodeURIComponent(userId)}/sessions`,
  session: (id: string) => `/admin/chat-history/sessions/${encodeURIComponent(id)}`,
  stats: "/admin/chat-history/stats",
} as const;

export const adminLoginHistoryEndpoints = {
  events: "/admin/login-history/events",
  user: (userId: string) => `/admin/login-history/users/${encodeURIComponent(userId)}`,
  revokeSession: (userId: string, familyId: string) =>
    `/admin/login-history/users/${encodeURIComponent(userId)}/sessions/${encodeURIComponent(familyId)}/revoke`,
  revokeAll: (userId: string) =>
    `/admin/login-history/users/${encodeURIComponent(userId)}/sessions/revoke-all`,
  lock: (userId: string) => `/admin/login-history/users/${encodeURIComponent(userId)}/lock`,
  unlock: (userId: string) => `/admin/login-history/users/${encodeURIComponent(userId)}/unlock`,
} as const;
