"use server";

import { personsEndpoints } from "@/lib/api/endpoints/persons";
import { ApiError } from "@/lib/api/errors";
import { serverFetch } from "@/lib/api/server";
import { getProfile } from "@/lib/auth/session";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

export async function deleteMemberProfile(memberId: string) {
  const profile = await getProfile();

  if (profile?.role !== "admin" && profile?.role !== "editor") {
    return {
      error: "Từ chối truy cập. Chỉ Admin hoặc Editor mới có quyền xoá hồ sơ.",
    };
  }

  // The backend refuses (409) while relationships still exist.
  try {
    await serverFetch(personsEndpoints.one(memberId), { method: "DELETE" });
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      return { error: error.message };
    }
    console.error("Error deleting person:", error);
    return { error: "Đã xảy ra lỗi khi xoá hồ sơ." };
  }

  // Revalidate and redirect
  revalidatePath("/dashboard/members");
  redirect("/dashboard/members");
}
