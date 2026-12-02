import type { ChatMessage, ChatSessionListItem } from "@/types/ai-advisor";

export type SessionSource = "local" | "server";

/** Sidebar row. `pinned`/`archived` are undefined for device-only sessions and old backends. */
export interface SessionMeta {
  id: string;
  title: string;
  updatedAt: string;
  source: SessionSource;
  pinned?: boolean;
  archived?: boolean;
}

/** A row of GET /api/chat/sessions; old backends omit `pinned`/`archived`. */
export type ServerSessionRow = Omit<ChatSessionListItem, "pinned" | "archived" | "title"> & {
  title: string | null;
  pinned?: unknown;
  archived?: unknown;
};

/**
 * Capability detection (plan P5.1/C1): pin, rename and archive exist only when the backend
 * returns boolean `pinned` on the row. Device-only sessions only support delete.
 */
export function supportsSessionActions(s: Pick<SessionMeta, "source" | "pinned">): boolean {
  return s.source === "server" && typeof s.pinned === "boolean";
}

export function toSessionMeta(row: ServerSessionRow): SessionMeta {
  return {
    id: row.id,
    title: row.title?.trim() || "Cuộc trò chuyện",
    updatedAt: row.updated_at,
    source: "server",
    pinned: typeof row.pinned === "boolean" ? row.pinned : undefined,
    archived: typeof row.archived === "boolean" ? row.archived : undefined,
  };
}

/** Message shown in the thread. Client-only flags are never sent to the server. */
export interface ThreadMessage extends ChatMessage {
  /** Stable React key. */
  key: string;
  /**
   * Stop pressed before any answer text arrived: an empty assistant stub marked "Đã dừng", shown in
   * this view only (the aborted turn is not persisted) and never sent back as history.
   */
  stopped?: boolean;
  /** Freshly received answer that is still being revealed. */
  revealing?: boolean;
  /** Transport / service error shown as an assistant bubble. */
  isError?: boolean;
}
