import { chatSessionsEndpoints } from "@/lib/api/endpoints/admin";
import { serverFetch } from "@/lib/api/server";
import { getUser } from "@/lib/auth/session";
import AiLoginRequired from "@/components/AiLoginRequired";
import AiAdvisorClient from "./AiAdvisorClient";
import { unstable_rethrow } from "next/navigation";

interface ServerSessionMeta {
  id: string;
  title: string | null;
  created_at: string;
  updated_at: string;
}

/** Members-only: anonymous visitors get a login prompt; members get their server-persisted sessions. */
export default async function AiAdvisorPage() {
  const user = await getUser();
  if (!user) return <AiLoginRequired />;

  let serverSessions: ServerSessionMeta[] = [];
  try {
    const data = await serverFetch<{ sessions: ServerSessionMeta[] }>(
      chatSessionsEndpoints.list,
    );
    serverSessions = data.sessions ?? [];
  } catch (error) {
    unstable_rethrow(error);
    console.error({ error }, "Failed to load chat sessions");
  }

  return <AiAdvisorClient isAuthenticated serverSessions={serverSessions} />;
}
