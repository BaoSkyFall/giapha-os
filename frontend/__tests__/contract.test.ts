import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isKnownStructuredType,
  isStructuredPayload,
  parseStructured,
  profileHref,
} from "@/lib/ai/structured";

const DIR = path.resolve(__dirname, "fixtures/structured");
const load = (name: string): unknown =>
  JSON.parse(readFileSync(path.join(DIR, `${name}.json`), "utf8"));

const VALID = [
  "person",
  "person_public_living",
  "relationship",
  "disambiguation",
  "not_found",
  "lunar_conversion",
  "lunar_anniversaries",
  "answer_llm_fallback",
  "unknown_type",
];

describe("structured contract v1 (shared fixtures)", () => {
  it("has exactly the canonical fixture set", () => {
    const files = readdirSync(DIR).filter((f) => f.endsWith(".json")).sort();
    expect(files).toEqual([...VALID, "bad_version"].map((n) => `${n}.json`).sort());
  });

  it.each(VALID)("%s parses and round-trips", (name) => {
    const raw = load(name);
    expect(parseStructured(raw)).toEqual(raw);
    expect(isStructuredPayload(raw)).toBe(true);
  });

  it("bad_version (schema_version 2) -> null", () => {
    expect(parseStructured(load("bad_version"))).toBeNull();
    expect(isStructuredPayload(load("bad_version"))).toBe(false);
  });

  it("unknown_type parses but is flagged for markdown fallback", () => {
    const p = parseStructured(load("unknown_type"));
    expect(p?.type).toBe("future_card");
    expect(isKnownStructuredType(p!.type)).toBe(false);
    for (const name of VALID.filter((n) => n !== "unknown_type")) {
      expect(isKnownStructuredType(parseStructured(load(name))!.type)).toBe(true);
    }
  });

  it("strips non-contract keys", () => {
    type Loose = Record<string, unknown> & { data: { primary_person: Record<string, unknown> } };
    const p = load("person") as Loose;
    p.reasoning_steps = [{ step: "x" }];
    p.data.primary_person.note = "<p>secret</p>";
    p.data.primary_person.profile_url = "https://evil.example";
    const out = parseStructured(p) as unknown as Loose;
    expect(out).not.toHaveProperty("reasoning_steps");
    expect(out.data.primary_person).not.toHaveProperty("note");
    expect(out.data.primary_person).not.toHaveProperty("profile_url");
  });

  it("rejects garbage", () => {
    expect(parseStructured(null)).toBeNull();
    expect(parseStructured("x")).toBeNull();
    expect(parseStructured({ schema_version: 1, mode: "x", type: "answer", message: "" })).toBeNull();
  });
});

describe("profileHref", () => {
  it("links UUIDs only", () => {
    expect(profileHref("11111111-1111-4111-8111-111111111111")).toBe(
      "/dashboard/members/11111111-1111-4111-8111-111111111111",
    );
    expect(profileHref("javascript:alert(1)")).toBeNull();
    expect(profileHref("//evil.example")).toBeNull();
    expect(profileHref("p001")).toBeNull();
    expect(profileHref(undefined)).toBeNull();
  });
});
