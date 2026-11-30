import MemberForm from "@/components/MemberForm";
import { personsEndpoints } from "@/lib/api/endpoints/persons";
import { serverFetch } from "@/lib/api/server";
import { getProfile } from "@/lib/auth/session";
import type { Person } from "@/types";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { notFound, unstable_rethrow } from "next/navigation";

interface PageProps {
  params: Promise<{ id: string }>;
}

export default async function EditMemberPage({ params }: PageProps) {
  const { id } = await params;

  const profile = await getProfile();

  if (profile?.role !== "admin" && profile?.role !== "editor") {
    return (
      <div className="min-h-screen flex items-center justify-center bg-stone-50">
        <div className="text-center">
          <h1 className="text-2xl font-bold text-stone-800">
            Truy cập bị từ chối
          </h1>
          <p className="text-stone-600 mt-2">
            Bạn không có quyền chỉnh sửa thành viên.
          </p>
        </div>
      </div>
    );
  }

  // Fetch Public Data
  const person = await serverFetch<Person>(personsEndpoints.one(id)).catch((error) => {
    unstable_rethrow(error);
    return null;
  });

  if (!person) {
    notFound();
  }

  // Fetch Private Data
  const privateData = await serverFetch<Record<string, unknown>>(
    personsEndpoints.private(id),
  ).catch((error) => {
    unstable_rethrow(error);
    return null;
  });

  const initialData = { ...person, ...privateData };

  return (
    <div className="flex-1 w-full relative flex flex-col pb-8">
      {/* Decorative background blurs */}
      {/* <div className="absolute -top-[20%] -left-[10%] w-[500px] h-[500px] bg-amber-200/20 rounded-full blur-[120px] pointer-events-none" /> */}
      {/* <div className="absolute top-[40%] -right-[10%] w-[400px] h-[400px] bg-stone-300/20 rounded-full blur-[100px] pointer-events-none" /> */}

      <div className="w-full relative z-20 py-4 px-4 sm:px-6 lg:px-8 max-w-3xl mx-auto flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Link
            href={`/dashboard/members/${id}`}
            className="p-2 -ml-2 text-stone-400 hover:text-stone-600 hover:bg-stone-100 rounded-full transition-colors"
            title="Quay lại danh sách"
          >
            <ArrowLeft className="size-5" />
          </Link>
          <h1 className="title">Chỉnh Sửa Thành Viên</h1>
        </div>
      </div>

      <main className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 py-4 sm:py-6 relative z-10 w-full flex-1">
        <MemberForm initialData={initialData} isEditing={true} isAdmin={true} />
      </main>
    </div>
  );
}
