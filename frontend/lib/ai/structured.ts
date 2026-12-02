/**
 * Structured answer contract v1 — runtime validation (SOURCE OF TRUTH).
 *
 * Mirrors: `backend/src/chat-sessions/structured.schema.ts` (same Zod schema, copied) and rag
 * `genealogy/contract.py`. Shared byte-identical fixtures live in
 * `frontend/__tests__/fixtures/structured/`. Change this file first, then the mirrors + fixtures.
 *
 * Written against the API subset that behaves the same in zod 3.25 and zod 4: unknown object keys
 * are stripped (never rendered), every list and string is bounded.
 */
import { z } from "zod";
import type { StructuredAnswerPayload, StructuredAnswerType } from "@/types/ai-advisor";

// ---------------------------------------------------------------- schema (keep in sync with backend)

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const id = z.string().regex(ID_RE);
const str = (max: number) => z.string().max(max);
const optStr = (max: number) => z.string().max(max).nullish();
const optInt = z.number().int().min(-10000).max(100000).nullish();
const isoDate = z.string().regex(ISO_DATE_RE);
const lunarDay = z.number().int().min(1).max(30);
const lunarMonth = z.number().int().min(1).max(12);

export const answerModeSchema = z.enum(["genealogy", "lunar"]);

export const deathAnniversaryLunarSchema = z.object({
  day: lunarDay,
  month: lunarMonth,
  is_leap_month: z.boolean().optional(),
  source: z.enum(["explicit_lunar", "assumed_lunar"]),
  text: str(300),
});

export const personProfileSchema = z.object({
  id,
  full_name: str(200),
  honorific: optStr(100),
  gender: optStr(20),
  generation: optInt,
  branch: optStr(100),
  birth_year: optInt,
  death_year: optInt,
  birth_display: optStr(100),
  death_display: optStr(100),
  father_name: optStr(200),
  mother_name: optStr(200),
  is_deceased: z.boolean().nullish(),
  avatar_url: optStr(2048),
  other_names: optStr(300),
  than_chu: optStr(300),
  mo_phan: optStr(200),
  death_anniversary_lunar: deathAnniversaryLunarSchema.nullish(),
  descendant_count: z.number().int().min(0).max(1000000).nullish(),
});

export const pathNodeSchema = z.object({
  id,
  full_name: str(200),
  generation: z.number().int().min(-10000).max(100000).nullable(),
  branch: z.string().max(100).nullable(),
  honorific: optStr(100),
});

export const relationshipSchema = z.object({
  relationship_type: str(50),
  a_calls_b: str(100),
  b_calls_a: str(100),
  description: str(2000),
  distance_a: z.number().int().min(0).max(1000),
  distance_b: z.number().int().min(0).max(1000),
  path: z.array(id).max(100),
  path_labels: z.array(str(200)).max(100),
  common_ancestor: personProfileSchema.nullish(),
  path_people: z.array(pathNodeSchema).max(100),
});

export const candidateSchema = z.object({
  person_id: id,
  display_name: str(300),
  honorific: optStr(100),
  generation: optInt,
  branch: optStr(100),
  birth_year: optInt,
  death_year: optInt,
  birth_display: optStr(100),
  death_display: optStr(100),
  father_name: optStr(200),
  mother_name: optStr(200),
  avatar_url: optStr(2048),
  is_deceased: z.boolean().nullish(),
});

export const provenanceSchema = z.object({
  source_id: str(200),
  source_type: str(50),
  title: str(300),
  record_id: optStr(200),
  verified: z.boolean(),
});

export const lunarPayloadSchema = z.object({
  kind: z.enum(["conversion", "anniversaries", "person_anniversary", "festival"]),
  conversion: z
    .object({
      direction: z.enum(["solar_to_lunar", "lunar_to_solar"]),
      solar_date: isoDate,
      lunar: z.object({
        day: lunarDay,
        month: lunarMonth,
        year: z.number().int().min(1).max(9999),
        is_leap_month: z.boolean(),
        can_chi_year: optStr(50),
      }),
      weekday: optStr(30),
    })
    .nullish(),
  anniversaries: z
    .array(
      z.object({
        person: pathNodeSchema,
        lunar_day: lunarDay,
        lunar_month: lunarMonth,
        is_leap_month: z.boolean().optional(),
        solar_date_this_year: isoDate,
        days_until: z.number().int().min(0).max(400),
      }),
    )
    .max(200)
    .nullish(),
  festival: z
    .object({
      name: str(200),
      lunar_day: lunarDay,
      lunar_month: lunarMonth,
      solar_date: isoDate,
      days_until: z.number().int().min(0).max(400).nullish(),
    })
    .nullish(),
  timezone: z.literal("Asia/Ho_Chi_Minh"),
});

export const structuredPayloadSchema = z.object({
  schema_version: z.literal(1),
  mode: answerModeSchema,
  type: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  message: str(20000),
  data: z
    .object({
      primary_person: personProfileSchema.nullish(),
      secondary_person: personProfileSchema.nullish(),
      related_persons: z.array(personProfileSchema).max(100).nullish(),
      relationship: relationshipSchema.nullish(),
      lunar: lunarPayloadSchema.nullish(),
    })
    .nullish(),
  candidates: z.array(candidateSchema).max(20).nullish(),
  suggestions: z.array(str(200)).max(6).nullish(),
  provenance: z.array(provenanceSchema).max(10).nullish(),
  verification_status: optStr(50),
  reason_code: optStr(100),
  is_demo_data: z.boolean().nullish(),
  meta: z
    .object({
      intent: optStr(100),
      latency_ms: z.number().min(0).max(3600000).nullish(),
      engine: z.enum(["deterministic", "llm"]).nullish(),
    })
    .nullish(),
});

// ---------------------------------------------------------------- client helpers

// Compile-time guard: the runtime schema must produce the documented contract type.
type Parsed = z.infer<typeof structuredPayloadSchema>;
const _contractCheck: Parsed extends StructuredAnswerPayload ? true : false = true;
void _contractCheck;

export const KNOWN_STRUCTURED_TYPES: readonly StructuredAnswerType[] = [
  "answer",
  "person",
  "relationship",
  "person_list",
  "disambiguation",
  "not_found",
  "clarification",
  "lunar",
  "unknown",
  "error",
];

/**
 * Validated payload, or `null` when `schema_version !== 1` or the schema fails. On `null` the
 * caller renders only the message `content` as markdown.
 */
export function parseStructured(x: unknown): StructuredAnswerPayload | null {
  if (!x || typeof x !== "object" || (x as { schema_version?: unknown }).schema_version !== 1) {
    return null;
  }
  const r = structuredPayloadSchema.safeParse(x);
  return r.success ? (r.data as StructuredAnswerPayload) : null;
}

/** True when `x` is a valid v1 payload (of any `type`). */
export function isStructuredPayload(x: unknown): x is StructuredAnswerPayload {
  return parseStructured(x) !== null;
}

/**
 * A valid v1 payload whose `type` this client has no card for: render `message` as markdown
 * plus sources and suggestion chips.
 */
export function isKnownStructuredType(type: string): type is StructuredAnswerType {
  return (KNOWN_STRUCTURED_TYPES as readonly string[]).includes(type);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Profile link built client-side; payload-supplied URLs are never used. Non-UUID → no link. */
export function profileHref(id: unknown): string | null {
  return typeof id === "string" && UUID_RE.test(id) ? `/dashboard/members/${id}` : null;
}

/** Full family tree rooted at a person (members page, tree view); null for a non-UUID id. */
export function treeHref(id: unknown): string | null {
  return typeof id === "string" && UUID_RE.test(id)
    ? `/dashboard/members?view=tree&rootId=${encodeURIComponent(id)}`
    : null;
}
