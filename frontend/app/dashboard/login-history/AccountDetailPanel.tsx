"use client";

import { formatDateTime } from "@/lib/admin-chat-format";
import { apiFetch } from "@/lib/api/client";
import { adminLoginHistoryEndpoints } from "@/lib/api/endpoints/admin";
import { authEndpoints } from "@/lib/api/endpoints/auth";
import { errorMessage } from "@/lib/api/errors";
import { adminActionText, failureReasonLabel, methodLabel } from "@/lib/login-history-format";
import { describeUserAgent } from "@/lib/user-agent";
import type {
  LoginEventRow,
  LoginHistoryUserDetail,
  RevokeResult,
} from "@/types/admin-login-history";
import { ChevronLeft, Loader2, LockKeyhole, LockKeyholeOpen, LogOut } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import ConfirmDialog from "./ConfirmDialog";

type Pending =
  | { kind: "revoke"; familyId: string; isCurrent: boolean }
  | { kind: "revokeAll" }
  | { kind: "lock" }
  | { kind: "unlock" };

interface Props {
  userId: string;
  currentUserId: string | null;
  onClose: () => void;
  /** Called after any mutation so the feed behind the panel refreshes. */
  onChanged: () => void;
}

function displayName(u: { fullName: string | null; phone: string | null }) {
  return u.fullName?.trim() || u.phone || "Không rõ tên";
}

function EventLine({ ev }: { ev: LoginEventRow }) {
  const action = adminActionText(ev);
  return (
    <li className="px-4 py-2.5 text-[13px]">
      <div className="flex items-center justify-between gap-2 text-xs text-stone-500">
        <span>{formatDateTime(ev.createdAt)}</span>
        {!action && <span>{methodLabel(ev.method)}</span>}
      </div>
      {action ? (
        <p className="mt-0.5 text-stone-700">{action}</p>
      ) : (
        <p className="mt-0.5">
          {ev.eventType === "login_success" ? (
            <span className="font-medium text-emerald-700">Đăng nhập thành công</span>
          ) : (
            <span className="font-medium text-heritage-red">
              {failureReasonLabel(ev.failureReason)}
            </span>
          )}
          <span className="text-stone-500">
            {" · "}
            {describeUserAgent(ev.userAgent)}
            {ev.ip ? ` · ${ev.ip}` : ""}
          </span>
        </p>
      )}
    </li>
  );
}

export default function AccountDetailPanel({ userId, currentUserId, onClose, onChanged }: Props) {
  const router = useRouter();
  const [data, setData] = useState<LoginHistoryUserDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      setError(null);
      try {
        const res = await apiFetch<LoginHistoryUserDetail>(
          adminLoginHistoryEndpoints.user(userId),
        );
        if (active) setData(res);
      } catch (err) {
        if (active) setError(errorMessage(err, "Không tải được thông tin tài khoản."));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [userId, reloadKey]);

  const reload = useCallback(() => {
    setLoading(true);
    setReloadKey((k) => k + 1);
  }, []);

  const isSelf = currentUserId !== null && currentUserId === userId;
  const target = data?.user;
  const canLock = !!target && !isSelf && (!target.isActive || target.role !== "admin");

  const signOutSelf = async () => {
    try {
      await apiFetch(authEndpoints.logout, { method: "POST", noRefresh: true });
    } catch {
      // the session is already revoked server-side; just leave
    }
    router.replace("/login");
    router.refresh();
  };

  const runAction = async () => {
    if (!pending) return;
    setBusy(true);
    setActionError(null);
    try {
      let result: RevokeResult | null = null;
      if (pending.kind === "revoke") {
        result = await apiFetch<RevokeResult>(
          adminLoginHistoryEndpoints.revokeSession(userId, pending.familyId),
          { method: "POST" },
        );
      } else if (pending.kind === "revokeAll") {
        result = await apiFetch<RevokeResult>(adminLoginHistoryEndpoints.revokeAll(userId), {
          method: "POST",
        });
      } else {
        await apiFetch(
          pending.kind === "lock"
            ? adminLoginHistoryEndpoints.lock(userId)
            : adminLoginHistoryEndpoints.unlock(userId),
          { method: "POST" },
        );
      }
      setPending(null);
      if (result?.isSelf) {
        await signOutSelf();
        return;
      }
      reload();
      onChanged();
    } catch (err) {
      setActionError(errorMessage(err, "Không thực hiện được thao tác."));
    } finally {
      setBusy(false);
    }
  };

  const name = target ? displayName(target) : "";
  let dialog: { title: string; body: ReactNode; confirm: string } | null = null;
  if (pending?.kind === "revoke") {
    dialog = {
      title: "Thu hồi phiên này?",
      body: pending.isCurrent
        ? "Đây là phiên hiện tại của bạn. Thu hồi sẽ đăng xuất bạn khỏi hệ thống ngay."
        : `Thiết bị này sẽ bị đăng xuất khỏi tài khoản của ${name}.`,
      confirm: "Thu hồi",
    };
  } else if (pending?.kind === "revokeAll") {
    dialog = {
      title: "Đăng xuất mọi thiết bị?",
      body: isSelf
        ? "Tất cả phiên của bạn, kể cả phiên hiện tại, sẽ bị thu hồi và bạn sẽ bị đăng xuất."
        : `Mọi phiên đăng nhập của ${name} sẽ bị thu hồi. Họ cần đăng nhập lại.`,
      confirm: "Đăng xuất mọi thiết bị",
    };
  } else if (pending?.kind === "lock") {
    dialog = {
      title: "Khóa tài khoản?",
      body: `${name} sẽ không thể đăng nhập cho đến khi được mở khóa.`,
      confirm: "Khóa tài khoản",
    };
  } else if (pending?.kind === "unlock") {
    dialog = {
      title: "Mở khóa tài khoản?",
      body: `${name} sẽ có thể đăng nhập trở lại.`,
      confirm: "Mở khóa",
    };
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-white">
      <div className="flex items-center gap-2 border-b border-stone-200 px-4 py-3">
        <button
          type="button"
          onClick={onClose}
          aria-label="Quay lại"
          className="flex items-center gap-1 rounded-lg px-2 py-1 text-sm font-medium text-stone-600 hover:bg-stone-100 lg:hidden"
        >
          <ChevronLeft className="size-4" />
          Quay lại
        </button>
        <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold text-stone-900">
          {target ? name : "Chi tiết tài khoản"}
        </h2>
        <button
          type="button"
          onClick={onClose}
          className="hidden rounded-lg px-2 py-1 text-sm text-stone-500 hover:bg-stone-100 lg:block"
        >
          Đóng
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {loading && !data ? (
          <div className="flex items-center justify-center gap-2 py-8 text-[13px] text-stone-500">
            <Loader2 className="size-4 animate-spin text-heritage-red" />
            Đang tải…
          </div>
        ) : error || !data ? (
          <div className="p-4 text-center text-sm text-stone-500">
            <p>{error ?? "Không tải được thông tin tài khoản."}</p>
            <button
              type="button"
              onClick={reload}
              className="mt-2 font-medium text-heritage-red hover:underline"
            >
              Thử lại
            </button>
          </div>
        ) : (
          <>
            <div className="border-b border-stone-200 px-4 py-4">
              <p className="text-sm text-stone-700">{data.user.phone ?? "—"}</p>
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                <span className="rounded-full bg-stone-100 px-2 py-0.5 font-medium text-stone-600">
                  {data.user.role}
                </span>
                <span
                  className={`rounded-full px-2 py-0.5 font-medium ${
                    data.user.isActive
                      ? "bg-emerald-100 text-emerald-800"
                      : "bg-stone-200 text-stone-700"
                  }`}
                >
                  {data.user.isActive ? "Đang hoạt động" : "Đã khóa"}
                </span>
                {data.user.lastSignInAt && (
                  <span className="text-stone-500">
                    Đăng nhập gần nhất {formatDateTime(data.user.lastSignInAt)}
                  </span>
                )}
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setActionError(null);
                    setPending({ kind: "revokeAll" });
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-stone-200 px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-50"
                >
                  <LogOut className="size-3.5" />
                  Đăng xuất mọi thiết bị
                </button>
                {canLock && (
                  <button
                    type="button"
                    onClick={() => {
                      setActionError(null);
                      setPending({ kind: data.user.isActive ? "lock" : "unlock" });
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                      data.user.isActive
                        ? "border-red-200 bg-red-50 text-red-700 hover:bg-red-100"
                        : "border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
                    }`}
                  >
                    {data.user.isActive ? (
                      <LockKeyhole className="size-3.5" />
                    ) : (
                      <LockKeyholeOpen className="size-3.5" />
                    )}
                    {data.user.isActive ? "Khóa tài khoản" : "Mở khóa tài khoản"}
                  </button>
                )}
              </div>
              {!isSelf && data.user.isActive && data.user.role === "admin" && (
                <p className="mt-2 text-xs text-stone-500">
                  Không thể khóa tài khoản admin. Hãy hạ quyền trước khi khóa.
                </p>
              )}
            </div>

            <section className="border-b border-stone-200">
              <h3 className="px-4 pb-2 pt-4 text-[13px] font-semibold uppercase tracking-wide text-stone-500">
                Phiên đang hoạt động ({data.sessions.length})
              </h3>
              {data.sessions.length === 0 ? (
                <p className="px-4 pb-4 text-sm text-stone-500">
                  Không có phiên nào đang hoạt động.
                </p>
              ) : (
                <ul className="divide-y divide-stone-100">
                  {data.sessions.map((s) => (
                    <li key={s.familyId} className="flex items-start gap-3 px-4 py-3">
                      <div className="min-w-0 flex-1 text-[13px]">
                        <p className="font-medium text-stone-800">
                          {describeUserAgent(s.userAgent)}
                          {s.isCurrent && (
                            <span className="ml-2 rounded-full bg-heritage-red/10 px-2 py-0.5 text-[11px] font-semibold text-heritage-red">
                              Phiên của bạn
                            </span>
                          )}
                        </p>
                        <p className="mt-0.5 text-xs text-stone-500">
                          Đăng nhập {formatDateTime(s.loginAt)} · Hoạt động{" "}
                          {formatDateTime(s.lastActiveAt)}
                        </p>
                        <p className="text-xs text-stone-500">IP {s.ip ?? "—"}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setActionError(null);
                          setPending({
                            kind: "revoke",
                            familyId: s.familyId,
                            isCurrent: s.isCurrent,
                          });
                        }}
                        className="shrink-0 rounded-md border border-stone-200 px-2.5 py-1 text-xs font-semibold text-stone-700 hover:bg-stone-50"
                      >
                        Thu hồi
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section>
              <h3 className="px-4 pb-2 pt-4 text-[13px] font-semibold uppercase tracking-wide text-stone-500">
                Sự kiện gần đây
              </h3>
              {data.events.length === 0 ? (
                <p className="px-4 pb-4 text-sm text-stone-500">Chưa có sự kiện.</p>
              ) : (
                <ul className="divide-y divide-stone-100">
                  {data.events.map((ev) => (
                    <EventLine key={ev.id} ev={ev} />
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>

      {dialog && (
        <ConfirmDialog
          title={dialog.title}
          body={dialog.body}
          confirmLabel={dialog.confirm}
          busy={busy}
          error={actionError}
          onConfirm={runAction}
          onCancel={() => setPending(null)}
        />
      )}
    </div>
  );
}
