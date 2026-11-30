import { getProfile } from "@/lib/auth/session";
import { redirect } from "next/navigation";
import ChatStatsClient from "./ChatStatsClient";

export default async function ChatStatsPage() {
  const profile = await getProfile();
  if (profile?.role !== "admin") {
    redirect("/dashboard");
  }

  return (
    <div className="flex-1 bg-stone-50/50 pt-6 sm:pt-8 w-full">
      <div className="max-w-[1600px] mx-auto px-4 pb-8 sm:px-6 lg:px-8 w-full">
        <ChatStatsClient />
      </div>
    </div>
  );
}
