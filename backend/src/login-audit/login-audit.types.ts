// Closed sets mirrored by the login_events CHECK constraints (migration 20261202000000_login_events).
export type LoginMethod = 'password' | 'otp' | 'register' | 'password_reset';

export type AdminEventType = 'admin_revoke_session' | 'admin_revoke_all' | 'admin_lock' | 'admin_unlock';

export type FailureReason =
  | 'wrong_password'
  | 'email_unconfirmed'
  | 'otp_invalid'
  | 'otp_expired'
  | 'otp_attempts_exceeded'
  | 'otp_not_found'
  | 'rate_limited'
  | 'account_inactive'
  | 'account_not_found'
  | 'account_exists'
  | 'reset_grant_invalid';

/** Request metadata recorded with a login event (a subset of AuthService's Ctx). */
export interface AuditCtx {
  ip: string;
  userAgent?: string;
}
