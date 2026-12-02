-- 20261203000100_chat_sessions_list_idx (hand-written; plan ai-advisor-v2 P2.1)
-- Exactly ONE statement: CREATE INDEX CONCURRENTLY cannot run inside a transaction block, and
-- Prisma only avoids the implicit multi-statement transaction for single-statement files.
-- Fallback if `prisma migrate deploy` rejects it on CI pg16: plain CREATE INDEX (small, per-user table).
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_sessions_user_list ON public.chat_sessions (user_id, archived, pinned DESC, updated_at DESC);
