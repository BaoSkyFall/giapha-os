import DeleteMemberButton from "@/components/DeleteMemberButton";
import MemberDetailContent from "@/components/MemberDetailContent";
import SyncFamilyButton from "@/components/SyncFamilyButton";
import { personsEndpoints } from "@/lib/api/endpoints/persons";
import { serverFetch } from "@/lib/api/server";
import { getProfile } from "@/lib/auth/session";
import type { Person } from "@/types";
import { ArrowLeft, GitBranch } from "lucide-react";
import Link from "next/link";
import { notFound, unstable_rethrow } from "next/navigation";

interface PageProps {
  params: Promise<{ id: string }>;
}

export default async function MemberDetailPage({ params }: PageProps) {
  const { id } = await params;

  const profile = await getProfile();

  const isAdmin = profile?.role === "admin";
  const canEdit = profile?.role === "admin" || profile?.role === "editor";

  // Fetch Person Public Data
  const person = await serverFetch<Person>(personsEndpoints.one(id)).catch(
    (error) => {
      unstable_rethrow(error);
      return null;
    },
  );

  if (!person) {
    notFound();
  }

  // Fetch Private Data if Admin
  let privateData: Record<string, unknown> | null = null;
  if (isAdmin) {
    const data = await serverFetch<Record<string, unknown>>(
      personsEndpoints.private(id),
    ).catch((error) => {
      unstable_rethrow(error);
      return null;
    });
    privateData = data && Object.keys(data).length > 0 ? data : null;
  }

  return (
    <div className="flex-1 w-full relative flex flex-col pb-8">
      {/* Decorative background blurs */}
      {/* <div className="absolute -top-[20%] left-0 w-[500px] h-[500px] bg-amber-200/20 rounded-full blur-[120px] pointer-events-none" /> */}
      {/* <div className="absolute top-[40%] right-0 w-[400px] h-[400px] bg-stone-300/20 rounded-full blur-[100px] pointer-events-none" /> */}

      <div className="w-full relative z-20 py-4 px-4 sm:px-6 lg:px-8 max-w-5xl mx-auto flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Link
            href="/dashboard/members"
            className="p-2 -ml-2 text-stone-400 hover:text-stone-600 hover:bg-stone-100 rounded-full transition-colors"
            title="Quay lại danh sách"
          >
            <ArrowLeft className="size-5" />
          </Link>
          <h1 className="title">Chi Tiết Thành Viên</h1>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2.5">
          <Link
            href={`/dashboard/members?view=tree&rootId=${encodeURIComponent(person.id)}`}
            className="flex items-center gap-1.5 px-4 py-2 bg-violet-100/80 text-violet-800 rounded-lg hover:bg-violet-200 font-medium text-sm shadow-sm border border-violet-200/60 transition-colors"
            data-testid="member-view-tree"
          >
            <GitBranch className="size-4 shrink-0" aria-hidden />
            <span className="whitespace-nowrap">Xem cây gia phả</span>
          </Link>
          {canEdit && (
            <>
              <Link
                href={`/dashboard/members/${id}/edit`}
                className="px-4 py-2 bg-stone-100/80 text-stone-700 rounded-lg hover:bg-stone-200 hover:text-stone-900 font-medium text-sm transition-all shadow-sm"
              >
                Chỉnh sửa
              </Link>
              <SyncFamilyButton
                personId={id}
                personGeneration={person.generation}
                personBranch={person.branch}
                className="px-4 py-2 bg-emerald-100/80 text-emerald-800 rounded-lg hover:bg-emerald-200 hover:text-emerald-900 shadow-sm"
              />
              <DeleteMemberButton memberId={id} />
            </>
          )}
        </div>
      </div>

      <main className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-4 sm:py-6 relative z-10 w-full flex-1">
        <div className="bg-white/60 rounded-2xl shadow-sm border border-stone-200/60 overflow-hidden hover:shadow-md transition-shadow duration-300">
          <MemberDetailContent
            person={person}
            privateData={privateData}
            isAdmin={isAdmin}
            canEdit={canEdit}
            currentUserRole={profile?.role}
          />
        </div>
      </main>
    </div>
  );
}
