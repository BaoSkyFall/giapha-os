import AdditionalDataRequestsList from "@/components/AdditionalDataRequestsList";
import { dataRequestsEndpoints } from "@/lib/api/endpoints/admin";
import { serverFetch } from "@/lib/api/server";
import { getProfile } from "@/lib/auth/session";
import { AdditionalDataRequestItem } from "@/types";
import { redirect, unstable_rethrow } from "next/navigation";

export default async function AdditionalDataRequestsPage() {
  const profile = await getProfile();
  if (profile?.role !== "admin" && profile?.role !== "editor") {
    redirect("/dashboard");
  }

  let typedRequests: AdditionalDataRequestItem[] = [];
  try {
    typedRequests = (
      await serverFetch<{ requests: AdditionalDataRequestItem[] }>(
        dataRequestsEndpoints.list,
      )
    ).requests;
  } catch (error) {
    unstable_rethrow(error);
    console.error("additional-data-requests.fetch.error", error);
  }

  return (
    <main className="flex-1 overflow-auto bg-stone-50/50 flex flex-col pt-8 relative w-full">
      <div className="max-w-7xl mx-auto px-4 pb-8 sm:px-6 lg:px-8 w-full relative z-10">
        <div className="mb-8">
          <h1 className="title">Yêu cầu bổ sung dữ liệu</h1>
          <p className="text-stone-500 mt-2 text-sm sm:text-base">
            Xem và xử lý các đề xuất cập nhật thành viên và quan hệ gia phả.
          </p>
        </div>

        <AdditionalDataRequestsList initialRequests={typedRequests} />
      </div>
    </main>
  );
}

