import { NOINDEX } from "@/lib/seo";
import CompleteProfileClient from "@/app/complete-profile/CompleteProfileClient";
import {
  FALLBACK_BRANCH_OPTIONS,
  FALLBACK_GENERATION_OPTIONS,
} from "@/utils/auth/profile";
import { getProfile, getUser } from "@/lib/auth/session";
import { redirect } from "next/navigation";

export const metadata = { title: "Hoàn tất hồ sơ", robots: NOINDEX };

export default async function CompleteProfilePage() {
  const user = await getUser();

  if (!user) {
    redirect("/login");
  }

  const profile = await getProfile(user.id);

  if (profile?.role === "admin") {
    redirect("/dashboard");
  }

  const branchOptions = FALLBACK_BRANCH_OPTIONS;
  const generationOptions = FALLBACK_GENERATION_OPTIONS;

  return (
    <div className="min-h-screen bg-rice-paper px-4 py-12 md:px-6">
      <CompleteProfileClient
        branchOptions={branchOptions}
        generationOptions={generationOptions}
        initialProfile={{
          fullName: profile?.full_name || "",
          birthYear: profile?.birth_year || null,
          birthMonth: profile?.birth_month || null,
          birthDay: profile?.birth_day || null,
          branch: profile?.branch || "",
          generation: profile?.generation || null,
          address: profile?.address || "",
        }}
      />
    </div>
  );
}
