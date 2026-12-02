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
  // 400 (validation) and 405 (backend without this route yet) are passed through for the UI.
  if (error instanceof ApiError && (error.status === 400 || error.status === 405)) {
    return NextResponse.json({ error: error.message }, { status: error.status });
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
 * PATCH /api/chat/sessions/[id]
 * Body `{title?: 1..120 chars, pinned?: boolean, archived?: boolean}` (at least one key).
 */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const { id } = await params;
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const patch: { title?: string; pinned?: boolean; archived?: boolean } = {};
  if (input.title !== undefined) {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (title.length < 1 || title.length > 120) {
      return NextResponse.json({ error: "title must be 1-120 characters" }, { status: 400 });
    }
    patch.title = title;
  }
  for (const key of ["pinned", "archived"] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== "boolean") {
      return NextResponse.json({ error: `${key} must be a boolean` }, { status: 400 });
    }
    patch[key] = input[key];
  }
  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ error: "Nothing to update" }, { status: 400 });
  }
  try {
    const data = await serverFetch<{ session?: unknown } | null>(chatSessionsEndpoints.patch(id), {
      method: "PATCH",
      body: patch,
    });
    const session = data && typeof data === "object" && "session" in data ? data.session : data;
    return NextResponse.json({ ok: true, ...(session ? { session } : {}) });
  } catch (error) {
    return toErrorResponse(error, "PATCH /api/chat/sessions/[id] failed", "Failed to update session");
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
