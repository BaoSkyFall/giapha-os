// ============================================================
// AI Advisor — Shared Type Definitions (contract v1)
//
// Source of truth for the structured answer contract, together with the runtime Zod schema in
// `frontend/lib/ai/structured.ts`. Mirrored by `backend/src/chat-sessions/structured.schema.ts`
// and rag `genealogy/contract.py`. Shared fixtures (byte-identical in all three places):
// `frontend/__tests__/fixtures/structured/*.json`.
// ============================================================

// Agent pipeline step identifiers (matches streaming label keys)
export type AgentStep = "parsing" | "searching" | "verifying" | "narrating";

/** Answer mode chosen in the composer. */
export type AnswerMode = "genealogy" | "lunar";

/** Structured payload types the UI renders as cards. Any other string falls back to markdown. */
export type StructuredAnswerType =
  | "answer"
  | "person"
  | "relationship"
  | "person_list"
  | "disambiguation"
  | "not_found"
  | "clarification"
  | "lunar"
  | "unknown"
  | "error";

// Streaming chunk format — NDJSON, one per line
export type StreamChunk =
  | { type: "agent_step"; step: AgentStep; label: string }
  | { type: "text"; delta: string }
  | { type: "structured"; payload: StructuredAnswerPayload }
  | { type: "done"; sessionId: string; subject?: PersonSummary }
  | { type: "error"; message: string; code?: string };

// Minimal person shape included in 'done' stream chunk
export interface PersonSummary {
  id: string;
  full_name: string;
  generation: number | null;
  birth_year: number | null;
  death_year: number | null;
  is_deceased: boolean;
}

// ---------------------------------------------------------------- structured payload (v1)

export interface DeathAnniversaryLunar {
  day: number;
  month: number;
  is_leap_month?: boolean;
  source: "explicit_lunar" | "assumed_lunar";
  text: string;
}

/**
 * Person as sent to the browser. Never contains: note, reasoning_steps, phone_number, citizen_id,
 * admin_note, occupation, current_residence, created_at, updated_at, father_id / mother_id /
 * *_ids, profile_url (the client builds profile links from `id`, see `profileHref`).
 */
export interface PersonProfileData {
  id: string;
  full_name: string;
  honorific?: string | null;
  gender?: string | null;
  generation?: number | null;
  branch?: string | null;
  birth_year?: number | null;
  death_year?: number | null;
  birth_display?: string | null;
  death_display?: string | null;
  father_name?: string | null;
  mother_name?: string | null;
  is_deceased?: boolean | null;
  avatar_url?: string | null;
  other_names?: string | null;
  than_chu?: string | null; // ≤300
  mo_phan?: string | null; // ≤200
  death_anniversary_lunar?: DeathAnniversaryLunar | null;
  descendant_count?: number | null;
}

export interface PathNode {
  id: string;
  full_name: string;
  generation: number | null;
  branch: string | null;
  honorific?: string | null;
}

export interface RelationshipData {
  relationship_type: string;
  a_calls_b: string;
  b_calls_a: string;
  description: string;
  distance_a: number;
  distance_b: number;
  path: string[];
  path_labels: string[];
  common_ancestor?: PersonProfileData | null;
  path_people: PathNode[];
}

export interface CandidatePerson {
  person_id: string;
  display_name: string;
  honorific?: string | null;
  generation?: number | null;
  branch?: string | null;
  birth_year?: number | null;
  death_year?: number | null;
  birth_display?: string | null;
  death_display?: string | null;
  father_name?: string | null;
  mother_name?: string | null;
  avatar_url?: string | null;
  is_deceased?: boolean | null;
}

export interface ProvenanceSource {
  source_id: string;
  source_type: string;
  title: string;
  record_id?: string | null;
  verified: boolean;
}

export interface LunarDate {
  day: number;
  month: number;
  year: number;
  is_leap_month: boolean;
  /** e.g. "Giáp Thìn" */
  can_chi_year?: string | null;
}

export interface LunarConversion {
  direction: "solar_to_lunar" | "lunar_to_solar";
  /** ISO date YYYY-MM-DD (Asia/Ho_Chi_Minh). */
  solar_date: string;
  lunar: LunarDate;
  weekday?: string | null;
}

export interface LunarAnniversary {
  person: PathNode;
  lunar_day: number;
  lunar_month: number;
  is_leap_month?: boolean;
  /** ISO date YYYY-MM-DD of the next occurrence this (lunar) year. */
  solar_date_this_year: string;
  days_until: number;
}

export interface LunarFestival {
  name: string;
  lunar_day: number;
  lunar_month: number;
  solar_date: string;
  days_until?: number | null;
}

export interface LunarPayload {
  kind: "conversion" | "anniversaries" | "person_anniversary" | "festival";
  conversion?: LunarConversion | null;
  anniversaries?: LunarAnniversary[] | null;
  festival?: LunarFestival | null;
  timezone: "Asia/Ho_Chi_Minh";
}

export interface StructuredAnswerData {
  primary_person?: PersonProfileData | null;
  secondary_person?: PersonProfileData | null;
  related_persons?: PersonProfileData[] | null;
  relationship?: RelationshipData | null;
  lunar?: LunarPayload | null;
}

export interface StructuredAnswerMeta {
  intent?: string | null;
  latency_ms?: number | null;
  engine?: "deterministic" | "llm" | null;
}

export interface StructuredAnswerPayload {
  schema_version: 1;
  mode: AnswerMode;
  /** Known values in `StructuredAnswerType`; an unknown string renders as markdown. */
  type: StructuredAnswerType | (string & {});
  message: string;
  data?: StructuredAnswerData | null;
  candidates?: CandidatePerson[] | null;
  suggestions?: string[] | null; // ≤6
  provenance?: ProvenanceSource[] | null; // ≤10
  verification_status?: string | null;
  reason_code?: string | null;
  is_demo_data?: boolean | null;
  meta?: StructuredAnswerMeta | null;
}

// ---------------------------------------------------------------- sessions

// Stored message format in chat_sessions.messages jsonb column
export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: string; // ISO 8601
  mode?: AnswerMode;
  /** Assistant messages only; validated with `parseStructured` before rendering. */
  structured?: StructuredAnswerPayload;
  subject_id?: string;
  metadata?: {
    query_type?: string;
  };
}

// chat_sessions row shape (matches Phase 1 schema)
export interface ChatSession {
  id: string;
  user_id: string;
  title: string | null;
  messages: ChatMessage[];
  scratchpad: ChatScratchpad;
  created_at: string;
  updated_at: string;
}

/** Row of GET /chat-sessions (list). */
export interface ChatSessionListItem {
  id: string;
  title: string | null;
  pinned: boolean;
  archived: boolean;
  created_at: string;
  updated_at: string;
}

// Scratchpad stored in chat_sessions.scratchpad
export interface ChatScratchpad {
  confirmed_subject_id?: string;
  pending_clarification?: boolean;
}

// POST /api/chat request body
export interface ChatRequestBody {
  message: string;
  session_id?: string;
  messages?: Array<{ role: "user" | "assistant"; content: string }>; // conversation history
  session_source?: ChatSessionSource; // determines persistence strategy
  mode?: AnswerMode;
  selected_person_id?: string; // UUID
  regenerate?: boolean;
}

/** Next → backend POST /internal/chat-sessions/append body. */
export type ChatAppendOp = "append" | "replace_last";
export interface ChatAppendBody {
  id?: string;
  title?: string;
  op: ChatAppendOp;
  messages: [ChatAppendMessage, ChatAppendMessage]; // [user, assistant]
}
export interface ChatAppendMessage {
  role: "user" | "assistant";
  content: string;
  timestamp?: string;
  mode?: AnswerMode;
  structured?: StructuredAnswerPayload;
}

/** Server-persisted (NestJS chat_sessions) sessions. */
export const SERVER_SESSION_SOURCE = "server";
/**
 * Pre-migration name of the server source, still present in sessions stored in browser
 * localStorage; accepted (and normalised to "server") for backward compatibility.
 */
export const LEGACY_SERVER_SESSION_SOURCE = "supabase";
export type ChatSessionSource =
  | "local"
  | typeof SERVER_SESSION_SOURCE
  | typeof LEGACY_SERVER_SESSION_SOURCE;
