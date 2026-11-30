import { chatSessionsEndpoints } from "@/lib/api/endpoints/admin";
import { ApiError } from "@/lib/api/errors";
import { serverFetch } from "@/lib/api/server";
import { NextResponse } from "next/server";

/**
 * GET /api/chat/sessions
 * Returns list of authenticated user's chat sessions (no messages for perf).
 */
export async function GET() {
  try {
    const data = await serverFetch<{ sessions: unknown[] }>(chatSessionsEndpoints.list);
    return NextResponse.json({ sessions: data.sessions ?? [] });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    console.error({ error }, "GET /api/chat/sessions failed");
    return NextResponse.json(
      { error: "Failed to load sessions" },
      { status: 500 }
    );
  }
}
