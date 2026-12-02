import { chatSessionsEndpoints } from "@/lib/api/endpoints/admin";
import { serverFetch } from "@/lib/api/server";
import { getProfile, getUser } from "@/lib/auth/session";
import AiLoginRequired from "@/components/AiLoginRequired";
import AiAdvisorClient from "./AiAdvisorClient";
import { firstName } from "./lib/firstName";
import type { ServerSessionRow } from "./types";
import { unstable_rethrow } from "next/navigation";

/** Members-only: anonymous visitors get a login prompt; members get their server-persisted sessions. */
export default async function AiAdvisorPage() {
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

  return <AiAdvisorClient serverSessions={serverSessions} firstName={firstName(fullName)} />;
}
