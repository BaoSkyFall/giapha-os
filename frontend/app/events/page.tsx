import config from "@/app/config";
import { DashboardProvider } from "@/components/DashboardContext";
import EventsList from "@/components/EventsList";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import MemberDetailModal from "@/components/MemberDetailModal";
import { UserProvider } from "@/components/UserProvider";
import { publicEndpoints } from "@/lib/api/endpoints/content";
import { serverFetch } from "@/lib/api/server";
import { computeEvents, type CustomEventRecord } from "@/utils/eventHelpers";
import { unstable_rethrow } from "next/navigation";
import { pageMetadata } from "@/lib/seo";

export const metadata = pageMetadata({
  title: "Sự kiện gia phả – Ngày giỗ, lễ tộc",
  description:
    "Lịch ngày giỗ (âm lịch), lễ và sự kiện chung của Tộc Phạm Phú, kèm địa điểm nhà thờ tộc để con cháu sắp xếp tham dự.",
  path: "/events",
});

export default async function PublicEventsPage() {
  type PublicEventsData = {
    persons: Array<
      Parameters<typeof computeEvents>[0][number] & { avatar_url: string | null }
    >;
    customEvents: CustomEventRecord[];
  };
  const { persons, customEvents } = await serverFetch<PublicEventsData>(
    publicEndpoints.events,
  ).catch((error) => {
    unstable_rethrow(error);
    console.error("Failed to load public events:", error);
    return { persons: [], customEvents: [] } as PublicEventsData;
  });

  return (
    <div className="min-h-screen bg-rice-paper flex flex-col">
      <Header siteName={config.siteName} />

      <UserProvider user={null} profile={null}>
        <DashboardProvider>
          <div className="flex-1 w-full relative flex flex-col pb-12">
            <div className="w-full relative z-20 py-6 px-4 sm:px-6 lg:px-8 max-w-3xl mx-auto">
              <h1 className="title">Sự kiện gia phả</h1>
              <p className="text-stone-500 mt-1 text-sm">
                Ngày giỗ (âm lịch) và các sự kiện chung của dòng họ.
              </p>
            </div>

            <main className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 w-full flex-1">
              <EventsList
                persons={persons ?? []}
                customEvents={customEvents ?? []}
                allowCustomEventManagement={false}
              />
            </main>
          </div>

          <MemberDetailModal />
        </DashboardProvider>
      </UserProvider>

      <Footer />
    </div>
  );
}
