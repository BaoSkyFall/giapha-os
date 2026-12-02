import { chatSessionsEndpoints } from "@/lib/api/endpoints/admin";
import { ApiError } from "@/lib/api/errors";
import { serverFetch } from "@/lib/api/server";
import { NextRequest, NextResponse } from "next/server";

type RouteParams = { params: Promise<{ id: string }> };

function toErrorResponse(error: unknown, label: string, fallback: string) {
  if (error instanceof ApiError && error.status === 401) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  // Foreign or missing sessions are both 404 in the backend.
  if (error instanceof ApiError && error.status === 404) {
    return NextResponse.json({ error: "Session not found" }, { status: 404 });
  }
  console.error({ error }, label);
  return NextResponse.json({ error: fallback }, { status: 500 });
}

/**
 * GET /api/chat/sessions/[id]
 * Returns full session with complete message history.
 */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  try {
    const data = await serverFetch<{ session: unknown }>(chatSessionsEndpoints.one(id));
    return NextResponse.json({ session: data.session });
  } catch (error) {
    return toErrorResponse(error, "GET /api/chat/sessions/[id] failed", "Internal server error");
  }
}

/**
 * DELETE /api/chat/sessions/[id]
 * Permanently deletes the session (owner only).
 */
export async function DELETE(_request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  try {
    await serverFetch(chatSessionsEndpoints.one(id), { method: "DELETE" });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return toErrorResponse(error, "DELETE /api/chat/sessions/[id] failed", "Failed to delete session");
  }
}
