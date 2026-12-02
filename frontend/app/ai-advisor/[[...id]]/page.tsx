import { chatSessionsEndpoints } from "@/lib/api/endpoints/admin";
import { serverFetch } from "@/lib/api/server";
import { getProfile, getUser } from "@/lib/auth/session";
import AiLoginRequired from "@/components/AiLoginRequired";
import AiAdvisorClient from "../AiAdvisorClient";
import { firstName } from "../lib/firstName";
import type { ServerSessionRow } from "../types";
import { redirect, unstable_rethrow } from "next/navigation";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Members-only: anonymous visitors get a login prompt; members get their server-persisted sessions.
 * `/ai-advisor/{id}` opens that conversation (one page for both URLs, so switching conversations
 * only changes the URL and Back returns to the previous conversation).
 */
export default async function AiAdvisorPage({ params }: { params: Promise<{ id?: string[] }> }) {
  const { id } = await params;
  const sessionId = id?.[0];
  if (id && (id.length > 1 || !sessionId || !UUID_RE.test(sessionId))) redirect("/ai-advisor");

  const user = await getUser();
  if (!user) return <AiLoginRequired />;

  let serverSessions: ServerSessionRow[] = [];
  try {
    const data = await serverFetch<{ sessions: ServerSessionRow[] }>(chatSessionsEndpoints.list);
    serverSessions = data.sessions ?? [];
  } catch (error) {
    unstable_rethrow(error);
    console.error({ error }, "Failed to load chat sessions");
  }

  const profile = await getProfile();
  const fullName =
    profile?.full_name ??
    (typeof user.user_metadata.full_name === "string" ? user.user_metadata.full_name : null);

  return <AiAdvisorClient serverSessions={serverSessions} firstName={firstName(fullName)} initialSessionId={sessionId} />;
}
