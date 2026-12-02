-- 20261203000000_chat_sessions_pin_archive (hand-written; plan ai-advisor-v2 P2.1)
-- Additive only: constant defaults are metadata-only on PG >= 11. Old rows read pinned=false, archived=false.
ALTER TABLE public.chat_sessions
  ADD COLUMN pinned boolean NOT NULL DEFAULT false,
  ADD COLUMN archived boolean NOT NULL DEFAULT false;

-- PATCH (rename / pin / archive) must not bump updated_at (list order = pinned DESC, updated_at DESC).
-- The baseline trigger set updated_at = now() on EVERY update; limit it to content writes.
-- Upsert/append also set updated_at = now() explicitly. Triggers are not tracked by prisma migrate diff.
DROP TRIGGER IF EXISTS tr_chat_sessions_updated_at ON public.chat_sessions;
CREATE TRIGGER tr_chat_sessions_updated_at BEFORE UPDATE OF messages, scratchpad ON public.chat_sessions
  FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();
