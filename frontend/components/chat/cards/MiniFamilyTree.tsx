"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { GitFork, Loader2, RefreshCw, User } from "lucide-react";
import { profileHref } from "@/lib/ai/structured";
import { safeAvatarUrl } from "./format";

export interface MiniFamilyTreeRoot {
  id: string;
  full_name: string;
  gender?: string;
  generation?: number | null;
  birth_year?: number | null;
  is_deceased?: boolean;
  avatar_url?: string | null;
}

export interface MiniFamilyTreeChild {
  id: string;
  full_name: string;
  gender?: string;
  birth_year?: number | null;
  is_deceased?: boolean;
  avatar_url?: string | null;
}

export interface MiniFamilyTreeProps {
  root: MiniFamilyTreeRoot;
  initialChildren?: MiniFamilyTreeChild[];
  /** Child to emphasise: the asked-about person when the tree starts at their parent. */
  highlightId?: string;
}

interface RawRelationshipItem {
  direction?: string;
  targetPerson?: {
    id?: string;
    full_name?: string;
    gender?: string;
    birth_year?: number | null;
    is_deceased?: boolean;
    avatar_url?: string | null;
  };
}

function getGenderAccent(gender?: string): string {
  if (gender === "female") return "bg-[#FDF2F2] text-[#B31D1D] border-[#B31D1D]/20";
  if (gender === "male") return "bg-[#FBF6EA] text-[#8F6A16] border-[#E8B931]/40";
  return "bg-[#F3EFE6] text-[#5C5750] border-[#d6d3d1]";
}

function NodeAvatar({
  fullName,
  gender,
  avatarUrl,
}: {
  fullName: string;
  gender?: string;
  avatarUrl?: string | null;
}) {
  const safeSrc = safeAvatarUrl(avatarUrl);
  if (safeSrc) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={safeSrc}
        alt={fullName}
        className="w-7 h-7 rounded-full object-cover border border-[#d6d3d1] shrink-0"
      />
    );
  }
  return (
    <span
      className={`w-7 h-7 rounded-full border flex items-center justify-center shrink-0 ${getGenderAccent(gender)}`}
    >
      <User className="w-3.5 h-3.5" />
    </span>
  );
}

export default function MiniFamilyTree({
  root,
  initialChildren,
  highlightId,
}: MiniFamilyTreeProps) {
  const [children, setChildren] = useState<MiniFamilyTreeChild[]>(
    initialChildren ?? [],
  );
  const [loading, setLoading] = useState<boolean>(initialChildren === undefined);
  const [error, setError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  const loadChildren = useCallback(
    async (signal?: AbortSignal) => {
      if (initialChildren !== undefined) {
        setChildren(initialChildren);
        setLoading(false);
        setError(null);
        return;
      }

      if (!profileHref(root.id)) {
        setChildren([]);
        setLoading(false);
        setError(null);
        return;
      }

      setLoading(true);
      setError(null);
      try {
        const res = await fetch(
          `/api/v1/persons/${encodeURIComponent(root.id)}/relationships`,
          {
            method: "GET",
            credentials: "same-origin",
            signal,
          },
        );
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const json = (await res.json()) as
          | { relationships?: RawRelationshipItem[] }
          | RawRelationshipItem[];
        const rawList = Array.isArray(json)
          ? json
          : Array.isArray(json?.relationships)
            ? json.relationships
            : [];

        const seen = new Set<string>();
        const directChildren: MiniFamilyTreeChild[] = [];
        for (const r of rawList) {
          if (r?.direction !== "child") continue;
          const tp = r.targetPerson;
          if (!tp?.id || !tp?.full_name || seen.has(tp.id)) continue;
          seen.add(tp.id);
          directChildren.push({
            id: tp.id,
            full_name: tp.full_name,
            gender: tp.gender,
            birth_year: tp.birth_year ?? null,
            is_deceased: tp.is_deceased,
            avatar_url: tp.avatar_url ?? null,
          });
        }
        if (!signal?.aborted) {
          setChildren(directChildren);
        }
      } catch (err) {
        if (signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) {
          return;
        }
        setError("Không thể tải thông tin con cái lúc này");
      }
      if (!signal?.aborted) {
        setLoading(false);
      }
    },
    [initialChildren, root.id],
  );

  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => loadChildren(controller.signal));
    return () => controller.abort();
  }, [loadChildren, retryCount]);

  return (
    <div className="mt-3 rounded-xl border border-[#d6d3d1] bg-[#F7F3EA] p-3.5">
      <div className="flex items-center justify-between gap-2 mb-3">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#B31D1D]">
          <GitFork className="w-3.5 h-3.5" />
          Phả hệ trực hệ (1 đời kế tiếp)
        </span>
        {root.generation !== null && root.generation !== undefined && (
          <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#FBF6EA] text-[#8F6A16] border border-[#E8B931]">
            Đời {root.generation}
          </span>
        )}
      </div>

      <div className="overflow-x-auto min-w-0 pb-1">
        <div className="min-w-fit flex flex-col items-center">
          {/* Root Node */}
          {(() => {
            const rootHref = profileHref(root.id);
            const rootInner = (
              <>
                <NodeAvatar
                  fullName={root.full_name}
                  gender={root.gender}
                  avatarUrl={root.avatar_url}
                />
                <div className="min-w-0 text-left">
                  <p className="text-xs font-bold text-[#292725] truncate">
                    {root.full_name}
                  </p>
                  <p className="text-[11px] text-[#5C5750]">
                    {root.birth_year ? `Sinh ${root.birth_year}` : "Chưa rõ năm sinh"}
                    {root.is_deceased ? " · Đã khuất" : ""}
                  </p>
                </div>
              </>
            );
            const rootClass =
              "inline-flex items-center gap-2.5 px-3 py-2 rounded-xl bg-[#FFFFFF] border-2 border-[#B31D1D] shadow-xs hover:bg-[#FDF2F2] transition-colors max-w-[260px]";
            return rootHref ? (
              <Link href={rootHref} className={rootClass}>
                {rootInner}
              </Link>
            ) : (
              <div className={rootClass}>{rootInner}</div>
            );
          })()}

          {/* Vertical connector from root */}
          <div className="w-px h-4 bg-[#d6d3d1]" aria-hidden="true" />

          {loading ? (
            <div className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-[#FFFFFF] border border-[#d6d3d1] text-xs text-[#5C5750]">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#B31D1D]" />
              Đang tải thông tin con cái...
            </div>
          ) : error ? (
            <div className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-[#FFFFFF] border border-[#B31D1D]/30 text-xs text-[#B31D1D]">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => setRetryCount((c) => c + 1)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#FDF2F2] hover:bg-[#B31D1D] hover:text-[#FFFFFF] transition-colors font-medium"
              >
                <RefreshCw className="w-3 h-3" />
                Thử lại
              </button>
            </div>
          ) : children.length === 0 ? (
            <div className="px-3 py-2 rounded-lg bg-[#FFFFFF] border border-[#d6d3d1] text-xs text-[#5C5750]">
              Chưa có thông tin con cái trong gia phả
            </div>
          ) : (
            <div className="flex flex-col items-center w-full">
              {/* Horizontal connector bar when multiple children */}
              {children.length > 1 && (
                <div
                  className="h-px bg-[#d6d3d1] w-[calc(100%-8rem)] min-w-[120px]"
                  aria-hidden="true"
                />
              )}

              <div className="flex flex-nowrap sm:flex-wrap items-start justify-center gap-2.5">
                {children.map((child) => {
                  const childHref = profileHref(child.id);
                  const childInner = (
                    <>
                      <NodeAvatar
                        fullName={child.full_name}
                        gender={child.gender}
                        avatarUrl={child.avatar_url}
                      />
                      <div className="min-w-0 text-left">
                        <p className="text-xs font-semibold text-[#292725] truncate">
                          {child.full_name}
                        </p>
                        <p className="text-[11px] text-[#5C5750] truncate">
                          {child.birth_year
                            ? `Sinh ${child.birth_year}${child.is_deceased ? " · Đã khuất" : ""}`
                            : child.is_deceased
                              ? "Đã khuất"
                              : child.gender === "male"
                                ? "Con trai"
                                : child.gender === "female"
                                  ? "Con gái"
                                  : "Con trực hệ"}
                        </p>
                      </div>
                    </>
                  );
                  const highlighted = child.id === highlightId;
                  const childClass = `inline-flex items-center gap-2 px-2.5 py-2 rounded-lg transition-colors w-[168px] hover:border-[#B31D1D] hover:bg-[#FAF8F3] ${
                    highlighted
                      ? "border-2 border-[#B31D1D] bg-[#FDF2F2]"
                      : "border border-[#d6d3d1] bg-[#FFFFFF]"
                  }`;
                  return (
                    <div
                      key={child.id}
                      className="flex flex-col items-center"
                      data-highlighted={highlighted ? "true" : undefined}
                    >
                      <div className="w-px h-3 bg-[#d6d3d1]" aria-hidden="true" />
                      {childHref ? (
                        <Link href={childHref} className={childClass}>
                          {childInner}
                        </Link>
                      ) : (
                        <div className={childClass}>{childInner}</div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
