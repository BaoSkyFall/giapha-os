-- 20261202000000_login_events (hand-written; verified with prisma migrate diff before/after, plan Rev 3)
-- Additive only: login audit + admin session actions feed (admin login history).
CREATE TABLE public.login_events (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  event_type text NOT NULL,
  user_id uuid,
  phone_number text,
  method text,
  failure_reason text,
  ip text,
  user_agent text,
  family_id uuid,
  actor_id uuid,
  dropped_count integer,
  CONSTRAINT login_events_pkey PRIMARY KEY (id),
  CONSTRAINT login_events_event_type_check CHECK (event_type IN ('login_success', 'login_failed',
    'admin_revoke_session', 'admin_revoke_all', 'admin_lock', 'admin_unlock', 'audit_dropped')),
  CONSTRAINT login_events_method_check CHECK (method IS NULL OR method IN ('password', 'otp', 'register', 'password_reset'))
);

CREATE INDEX idx_login_events_created_at ON public.login_events (created_at DESC);
CREATE INDEX idx_login_events_user_created ON public.login_events (user_id, created_at DESC);
CREATE INDEX idx_login_events_ip ON public.login_events (ip);
CREATE INDEX idx_login_events_phone_trgm ON public.login_events USING gin (phone_number gin_trgm_ops);

ALTER TABLE public.login_events ADD CONSTRAINT login_events_user_id_fkey FOREIGN KEY (user_id)
  REFERENCES public.users(id) ON DELETE SET NULL ON UPDATE NO ACTION;
ALTER TABLE public.login_events ADD CONSTRAINT login_events_actor_id_fkey FOREIGN KEY (actor_id)
  REFERENCES public.users(id) ON DELETE SET NULL ON UPDATE NO ACTION;
