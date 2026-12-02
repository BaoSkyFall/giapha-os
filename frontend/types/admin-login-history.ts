// Admin login history + session management (GET/POST /v1/admin/login-history/*)

type LoginEventType =
  | "login_success"
  | "login_failed"
  | "admin_revoke_session"
  | "admin_revoke_all"
  | "admin_lock"
  | "admin_unlock"
  | "audit_dropped";

export interface LoginEventRow {
  id: string;
  createdAt: string;
  eventType: LoginEventType;
  method: string | null;
  failureReason: string | null;
  droppedCount: number | null;
  ip: string | null;
  userAgent: string | null;
  phoneNumber: string | null;
  familyId: string | null;
  user: { id: string; fullName: string | null; phone: string | null } | null;
  actor: { id: string; fullName: string | null } | null;
}

export interface LoginEventsPage {
  items: LoginEventRow[];
  nextOffset: number | null;
  truncated: boolean;
}

interface LoginSessionRow {
  familyId: string;
  loginAt: string;
  lastActiveAt: string;
  ip: string | null;
  userAgent: string | null;
  isCurrent: boolean;
}

export interface LoginHistoryUserDetail {
  user: {
    id: string;
    fullName: string | null;
    phone: string | null;
    role: string;
    isActive: boolean;
    lastSignInAt: string | null;
  };
  sessions: LoginSessionRow[];
  events: LoginEventRow[];
}

export interface RevokeResult {
  revoked: number;
  isSelf: boolean;
}
