import { ApiError } from "@/lib/api/errors";
import { serverFetch } from "@/lib/api/server";
import { authEndpoints } from "@/lib/api/endpoints/auth";
import type { Profile, SessionUser } from "@/types";
import { cookies } from "next/headers";
import { cache } from "react";
import { unstable_rethrow } from "next/navigation";

interface MeResponse {
  user: Omit<SessionUser, "user_metadata"> & { user_metadata?: SessionUser["user_metadata"] | null };
  profile: Profile | null;
}

/** One `GET /v1/auth/me` per request; null when signed out (401) or the backend is unreachable. */
const getMe = cache(async (): Promise<MeResponse | null> => {
  const cookieStore = await cookies();
  if (!cookieStore.get("gp_at")?.value) return null;
  try {
    return await serverFetch<MeResponse>(authEndpoints.me);
  } catch (err) {
    unstable_rethrow(err);
    if (!(err instanceof ApiError) || err.status !== 401) {
      console.error("[session] /auth/me failed:", err instanceof Error ? err.message : err);
    }
    return null;
  }
});

export const getUser = cache(async (): Promise<SessionUser | null> => {
  const me = await getMe();
  if (!me?.user) return null;
  return { ...me.user, user_metadata: me.user.user_metadata ?? {} };
});

/** Same signature as the old Supabase helper; only the signed-in user's own profile is readable. */
export const getProfile = cache(async (userId?: string): Promise<Profile | null> => {
  const me = await getMe();
  if (!me?.profile) return null;
  if (userId && userId !== me.profile.id) return null;
  return me.profile;
});

export const getIsAdmin = cache(async () => {
  const profile = await getProfile();
  return profile?.role === "admin";
});
