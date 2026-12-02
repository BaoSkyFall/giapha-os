import { getProfile } from "@/lib/auth/session";
import { redirect } from "next/navigation";
import LoginHistoryClient from "./LoginHistoryClient";

function first(v: string | string[] | undefined): string | null {
  const s = Array.isArray(v) ? v[0] : v;
  return s ? s : null;
}

export default async function LoginHistoryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const profile = await getProfile();
  if (profile?.role !== "admin") {
    redirect("/dashboard");
  }

  const params = await searchParams;
  const user = first(params.user);

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-stone-50/50 pt-6 sm:pt-8 w-full">
      <div className="flex-1 min-h-0 flex flex-col w-full max-w-[1600px] mx-auto px-4 pb-4 sm:px-6 sm:pb-6 lg:px-8">
        <div className="mb-5 sm:mb-6">
          <h1 className="title">Lịch sử đăng nhập</h1>
          <p className="text-stone-500 mt-2 text-sm sm:text-base">
            Theo dõi mọi lần đăng nhập và quản lý phiên đăng nhập của thành viên
          </p>
        </div>
        <LoginHistoryClient initialUserId={user} />
      </div>
    </div>
  );
}
