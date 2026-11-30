export type UserRole = 'admin' | 'editor' | 'member';

/** The authenticated principal attached to `req.user` by JwtAuthGuard. */
export interface AuthUser {
  id: string;
  role: UserRole;
  /** refresh-token family id of the session */
  sid: string;
  /** profile complete (members) — admins/editors are always true */
  pc: boolean;
}
