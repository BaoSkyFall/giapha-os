import { chatSessionsEndpoints } from "@/lib/api/endpoints/admin";
import { ApiError } from "@/lib/api/errors";
import { serverFetch } from "@/lib/api/server";
import { NextRequest, NextResponse } from "next/server";

/**
 * GET /api/chat/sessions?q=&archived=
 * Returns list of authenticated user's chat sessions (no messages for perf).
 * `q` (≤100 chars) and `archived` ("true"/"false") are forwarded to the backend.
 */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const q = params.get("q")?.trim().slice(0, 100) || undefined;
  const archivedParam = params.get("archived");
  const archived =
    archivedParam === "true" || archivedParam === "false" ? archivedParam : undefined;
  try {
    const data = await serverFetch<{ sessions: unknown[] }>(chatSessionsEndpoints.list, {
      query: { q, archived },
    });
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
