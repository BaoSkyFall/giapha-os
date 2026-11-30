import AdminEventsManager from "@/components/AdminEventsManager";
import { CustomEventRecord } from "@/utils/eventHelpers";
import { eventsEndpoints } from "@/lib/api/endpoints/content";
import { serverFetch } from "@/lib/api/server";
import { getProfile } from "@/lib/auth/session";
import { redirect, unstable_rethrow } from "next/navigation";

export const metadata = {
  title: "Quản lý sự kiện",
};

export default async function ManageEventsPage() {
  const profile = await getProfile();
  const isAdmin = profile?.role === "admin";

  if (!isAdmin) {
    redirect("/dashboard/events");
  }

  let initialEvents: CustomEventRecord[] = [];
  try {
    initialEvents = (
      await serverFetch<{ events: CustomEventRecord[] }>(eventsEndpoints.list)
    ).events;
  } catch (error) {
    unstable_rethrow(error);
    console.error("Error fetching custom events:", error);
  }

  return (
    <main className="flex-1 overflow-auto bg-stone-50/50 flex flex-col pt-8 relative w-full">
      <div className="max-w-7xl mx-auto px-4 pb-8 sm:px-6 lg:px-8 w-full relative z-10">
        <div className="mb-8 flex flex-col gap-2">
          <h1 className="title">Quản lý sự kiện</h1>
          <p className="text-stone-500 text-sm sm:text-base">
            Quản lý sự kiện tùy chỉnh của dòng họ: tìm kiếm, thêm mới, chỉnh sửa
            và xóa.
          </p>
        </div>

        <AdminEventsManager initialEvents={initialEvents} />
      </div>
    </main>
  );
}
