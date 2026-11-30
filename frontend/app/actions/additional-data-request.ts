"use server";

import { dataRequestsEndpoints } from "@/lib/api/endpoints/admin";
import { errorMessage } from "@/lib/api/errors";
import { serverFetch } from "@/lib/api/server";
import { getProfile } from "@/lib/auth/session";
import { revalidatePath } from "next/cache";

type RelationshipDirection = "parent" | "child" | "spouse";
type ChildRelationshipType = "biological_child" | "adopted_child";
type RelationshipType = "marriage" | ChildRelationshipType;

interface SubmitRelationshipAdditionInput {
  targetPersonId?: string;
  targetNewPerson?: {
    fullName?: string | null;
    gender?: "male" | "female" | "other";
    birthYear?: number | string | null;
    birthDateText?: string | null;
    note?: string | null;
  };
  direction: RelationshipDirection;
  relationshipType?: RelationshipType;
  note?: string | null;
}

export interface SubmitAdditionalDataRequestInput {
  personId: string;
  personChanges?: Record<string, unknown>;
  privateChanges?: Record<string, unknown>;
  relationshipAdditions?: SubmitRelationshipAdditionInput[];
  submitterNote?: string | null;
}

// Validation, the approval transaction and the Telegram / SMS notifications live in the backend
// (POST /v1/data-requests, /:id/approve, /:id/reject, /sms-test).

type ActionResult = {
  success?: true;
  error?: string;
  warning?: string;
  message?: string;
  requestId?: string;
  status?: "approved" | "rejected";
  reviewedAt?: string;
};

export async function submitAdditionalDataRequest(
  input: SubmitAdditionalDataRequestInput,
): Promise<ActionResult> {
  const profile = await getProfile();
  if (!profile) return { error: "Bạn chưa đăng nhập." };
  if (profile.role === "admin") {
    return { error: "Quản trị viên hãy cập nhật trực tiếp, không gửi yêu cầu." };
  }

  try {
    const result = await serverFetch<{
      success: true;
      requestId: string;
      warning?: string;
    }>(dataRequestsEndpoints.list, { method: "POST", body: input });

    revalidatePath("/dashboard/additional-data-requests");
    revalidatePath("/dashboard/members");
    return result;
  } catch (error) {
    return { error: errorMessage(error, "Không thể gửi yêu cầu.") };
  }
}

export async function approveAdditionalDataRequest(
  requestId: string,
  decisionNote?: string | null,
): Promise<ActionResult> {
  const profile = await getProfile();
  if (!profile || (profile.role !== "admin" && profile.role !== "editor")) {
    return { error: "Chỉ biên tập viên hoặc quản trị viên mới được phê duyệt yêu cầu." };
  }

  try {
    const result = await serverFetch<{
      success: true;
      status: "approved";
      reviewedAt: string;
      warning?: string;
    }>(dataRequestsEndpoints.approve(requestId), {
      method: "POST",
      body: { decisionNote: decisionNote ?? null },
    });

    revalidatePath("/dashboard/additional-data-requests");
    revalidatePath("/dashboard/members");
    return result;
  } catch (error) {
    return { error: errorMessage(error, "Không thể phê duyệt yêu cầu.") };
  }
}

export async function rejectAdditionalDataRequest(
  requestId: string,
  decisionNote?: string | null,
): Promise<ActionResult> {
  const profile = await getProfile();
  if (!profile || (profile.role !== "admin" && profile.role !== "editor")) {
    return { error: "Chỉ biên tập viên hoặc quản trị viên mới được từ chối yêu cầu." };
  }

  try {
    const result = await serverFetch<{
      success: true;
      status: "rejected";
      reviewedAt: string;
      warning?: string;
    }>(dataRequestsEndpoints.reject(requestId), {
      method: "POST",
      body: { decisionNote: decisionNote ?? null },
    });

    revalidatePath("/dashboard/additional-data-requests");
    return result;
  } catch (error) {
    return { error: errorMessage(error, "Không thể từ chối yêu cầu.") };
  }
}

export async function sendLatestApprovedAdditionalDataRequestSmsTest(): Promise<ActionResult> {
  const profile = await getProfile();
  if (!profile || profile.role !== "admin") {
    return { error: "Chỉ quản trị viên mới được gửi SMS thử nghiệm." };
  }

  try {
    return await serverFetch<{
      success: true;
      warning?: string;
      message?: string;
    }>(dataRequestsEndpoints.smsTest, { method: "POST" });
  } catch (error) {
    return { error: errorMessage(error, "Không gửi được SMS thử nghiệm.") };
  }
}
