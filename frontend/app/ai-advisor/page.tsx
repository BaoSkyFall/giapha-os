import { chatSessionsEndpoints } from "@/lib/api/endpoints/admin";
import { serverFetch } from "@/lib/api/server";
import { getUser } from "@/lib/auth/session";
import AiAdvisorClient from "./AiAdvisorClient";
import { unstable_rethrow } from "next/navigation";

interface ServerSessionMeta {
  id: string;
  title: string | null;
  created_at: string;
  updated_at: string;
}

/** Fetch server-persisted sessions for logged-in users. Anonymous → empty array. */
export default async function AiAdvisorPage() {
  const user = await getUser();
  const isAuthenticated = !!user;

  let serverSessions: ServerSessionMeta[] = [];
  if (isAuthenticated) {
    try {
      const data = await serverFetch<{ sessions: ServerSessionMeta[] }>(
        chatSessionsEndpoints.list,
      );
      serverSessions = data.sessions ?? [];
    } catch (error) {
      unstable_rethrow(error);
      console.error({ error }, "Failed to load chat sessions");
    }
  }

  return (
    <AiAdvisorClient
      isAuthenticated={isAuthenticated}
      serverSessions={serverSessions}
    />
  );
}
