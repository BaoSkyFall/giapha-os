"use client";

import { apiFetch } from "@/lib/api/client";
import { personsEndpoints } from "@/lib/api/endpoints/persons";
import { RefreshCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

interface SyncFamilyButtonProps {
  personId: string;
  personGeneration: number | null;
  personBranch: string | null;
  className?: string;
}

export default function SyncFamilyButton({
  personId,
  personGeneration,
  personBranch,
  className = "",
}: SyncFamilyButtonProps) {
  const router = useRouter();
  const [syncing, setSyncing] = useState(false);
  const [result, setResult] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);

  const handleSync = async () => {
    if (
      !confirm(
        `Đồng bộ nhánh "${personBranch || "(trống)"}" và đời thứ ${personGeneration ?? "?"} cho tất cả vợ/chồng và con cái?`,
      )
    ) {
      return;
    }

    setSyncing(true);
    setResult(null);

    try {
      // Spouses get this person's branch + generation; children get the branch,
      // generation + 1 and a per-gender birth_order (by created_at) — one backend transaction.
      const { updated, spouses, children } = await apiFetch<{
        updated: number;
        spouses: number;
        children: number;
      }>(personsEndpoints.syncFamily(personId), { method: "POST" });

      setResult({
        type: "success",
        message: `Đã đồng bộ ${updated} người (${spouses} vợ/chồng, ${children} con).`,
      });
      router.refresh();
    } catch (err: unknown) {
      const e = err as Error;
      setResult({
        type: "error",
        message: "Lỗi đồng bộ: " + e.message,
      });
    } finally {
      setSyncing(false);
      setTimeout(() => setResult(null), 5000);
    }
  };

  return (
    <>
      <button
        onClick={handleSync}
        disabled={syncing}
        className={`flex items-center gap-1.5 font-medium text-sm transition-all disabled:opacity-50 ${className}`}
        title="Đồng bộ nhánh và đời cho vợ/chồng và con cái"
      >
        <RefreshCw className={`size-4 ${syncing ? "animate-spin" : ""}`} />
        <span className="hidden sm:inline">
          {syncing ? "Đang đồng bộ..." : "Đồng bộ"}
        </span>
      </button>
      {result && (
        <span
          className={`text-xs font-medium ${result.type === "success" ? "text-green-600" : "text-red-600"}`}
        >
          {result.message}
        </span>
      )}
    </>
  );
}
