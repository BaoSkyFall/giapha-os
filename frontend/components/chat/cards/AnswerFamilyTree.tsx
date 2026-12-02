"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { GitFork } from "lucide-react";
import type { PersonProfileData } from "@/types/ai-advisor";
import { treeHref } from "@/lib/ai/structured";
import { displayName, safeAvatarUrl } from "./format";
import MiniFamilyTree, { type MiniFamilyTreeRoot } from "./MiniFamilyTree";

/**
 * Where the 1-generation tree starts:
 * - `person`: that person;
 * - `parentOf`: the recorded father (else mother) of `person`, read from the relationships API;
 *   when none is recorded the tree starts at `person`.
 * `highlightId` marks the asked-about person among the children.
 */
export type TreeRootSpec =
  | { kind: "person"; person: PersonProfileData; highlightId?: string }
  | { kind: "parentOf"; person: PersonProfileData; highlightId?: string };

const PARENT_INTENTS = new Set(["FATHER_OF", "MOTHER_OF", "PARENTS_OF"]);
const SIBLING_INTENTS = new Set(["SIBLINGS_OF", "BROTHERS_OF", "SISTERS_OF"]);

/**
 * Tree root for an answer. A question about someone's parents or siblings roots the tree one
 * generation up, at the parent, so the asked-about person appears among the children; any other
 * answer roots it at the primary person.
 */
export function treeRootFor(
  intent: string | null | undefined,
  primary: PersonProfileData | null | undefined,
  related: PersonProfileData[] | null | undefined,
): TreeRootSpec | null {
  if (!primary) return null;
  const key = (intent ?? "").toUpperCase();
  if (PARENT_INTENTS.has(key)) {
    const parents = (related ?? []).filter((p) => p && p.id !== primary.id);
    const wanted = key === "MOTHER_OF" ? "female" : "male";
    const parent = parents.find((p) => p.gender === wanted) ?? parents[0];
    return parent
      ? { kind: "person", person: parent, highlightId: primary.id }
      : { kind: "parentOf", person: primary, highlightId: primary.id };
  }
  if (SIBLING_INTENTS.has(key)) return { kind: "parentOf", person: primary, highlightId: primary.id };
  return { kind: "person", person: primary };
}

function rootOf(p: PersonProfileData): MiniFamilyTreeRoot {
  return {
    id: p.id,
    full_name: displayName(p),
    gender: p.gender ?? undefined,
    generation: p.generation,
    birth_year: p.birth_year,
    is_deceased: p.is_deceased ?? undefined,
    avatar_url: safeAvatarUrl(p.avatar_url) ?? null,
  };
}

interface RawRelationship {
  direction?: string;
  targetPerson?: {
    id?: string;
    full_name?: string;
    gender?: string;
    generation?: number | null;
    birth_year?: number | null;
    is_deceased?: boolean;
    avatar_url?: string | null;
  };
}

type ParentLookup = { personId: string; root: MiniFamilyTreeRoot | null };

/** Father (else mother) of `personId`; `undefined` while loading, `null` when none is recorded. */
function useParentRoot(personId: string | null): MiniFamilyTreeRoot | null | undefined {
  const [result, setResult] = useState<ParentLookup | null>(null);
  useEffect(() => {
    if (!personId || !treeHref(personId)) return;
    const controller = new AbortController();
    const settle = (root: MiniFamilyTreeRoot | null) => {
      if (!controller.signal.aborted) setResult({ personId, root });
    };
    fetch(`/api/v1/persons/${encodeURIComponent(personId)}/relationships`, {
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((json: { relationships?: RawRelationship[] } | RawRelationship[]) => {
        const list = Array.isArray(json) ? json : (json.relationships ?? []);
        const parents = list.flatMap((r) =>
          r?.direction === "parent" && r.targetPerson?.id && r.targetPerson.full_name ? [r.targetPerson] : [],
        );
        const p = parents.find((x) => x.gender === "male") ?? parents[0];
        settle(
          p
            ? {
                id: p.id as string,
                full_name: p.full_name as string,
                gender: p.gender,
                generation: p.generation ?? null,
                birth_year: p.birth_year ?? null,
                is_deceased: p.is_deceased,
                avatar_url: safeAvatarUrl(p.avatar_url) ?? null,
              }
            : null,
        );
      })
      .catch(() => settle(null));
    return () => controller.abort();
  }, [personId]);
  if (!personId) return null;
  return result?.personId === personId ? result.root : undefined;
}

/** 1-generation tree for an answer, plus a link to the full tree at the same root. */
export default function AnswerFamilyTree({ spec }: { spec: TreeRootSpec }) {
  const parent = useParentRoot(spec.kind === "parentOf" ? spec.person.id : null);
  if (spec.kind === "parentOf" && parent === undefined) return null; // still looking up the parent

  // No recorded parent: the tree starts at the asked-about person.
  const root = spec.kind === "parentOf" && parent ? parent : rootOf(spec.person);
  const highlightId = root.id === spec.highlightId ? undefined : spec.highlightId;
  const href = treeHref(root.id);
  if (!href) return null;

  return (
    <section aria-label="Cây gia phả 1 đời" className="flex flex-col gap-2" data-testid="person-mini-tree">
      <MiniFamilyTree key={root.id} root={root} highlightId={highlightId} />
      <Link
        href={href}
        className="inline-flex w-fit items-center gap-1.5 rounded-[10px] border border-altar-wood/15 bg-white px-3 py-1.5 text-[12.5px] font-semibold text-stone-700 transition-colors hover:border-heritage-red/40 hover:text-heritage-red focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heritage-red"
      >
        <GitFork className="size-3.5 text-heritage-red" aria-hidden />
        Xem cây gia phả
      </Link>
    </section>
  );
}
