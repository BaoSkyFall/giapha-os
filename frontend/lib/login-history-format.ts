// Vietnamese labels for the admin login history. Relative imports only (unit-testable).

const FAILURE_REASON_LABELS: Record<string, string> = {
  wrong_password: "Sai mật khẩu",
  email_unconfirmed: "Tài khoản chưa xác nhận",
  otp_invalid: "Sai mã OTP",
  otp_expired: "OTP hết hạn",
  otp_attempts_exceeded: "Nhập sai OTP quá số lần",
  otp_not_found: "Không có yêu cầu OTP hợp lệ",
  rate_limited: "Bị giới hạn tần suất",
  account_inactive: "Tài khoản bị khóa",
  account_not_found: "Không có tài khoản",
  account_exists: "Số đã có tài khoản",
  reset_grant_invalid: "Mã đặt lại không hợp lệ",
};

const METHOD_LABELS: Record<string, string> = {
  password: "Mật khẩu",
  otp: "OTP",
  register: "Đăng ký",
  password_reset: "Đặt lại mật khẩu",
};

export function failureReasonLabel(reason: string | null | undefined): string {
  if (!reason) return "Thất bại";
  return FAILURE_REASON_LABELS[reason] ?? reason;
}

export function methodLabel(method: string | null | undefined): string {
  if (!method) return "—";
  return METHOD_LABELS[method] ?? method;
}

interface AdminActionRow {
  eventType: string;
  droppedCount?: number | null;
  phoneNumber?: string | null;
  actor?: { fullName: string | null } | null;
  user?: { fullName: string | null; phone: string | null } | null;
}

/** Sentence for admin_* rows and audit_dropped; null for ordinary login events. */
export function adminActionText(row: AdminActionRow): string | null {
  if (row.eventType === "audit_dropped") {
    return `Mất ${row.droppedCount ?? 0} bản ghi nhật ký`;
  }
  const actor = row.actor?.fullName?.trim() || "Admin";
  const target =
    row.user?.fullName?.trim() || row.user?.phone || row.phoneNumber || "không rõ";
  switch (row.eventType) {
    case "admin_revoke_session":
      return `Admin ${actor} đã thu hồi phiên của ${target}`;
    case "admin_revoke_all":
      return `Admin ${actor} đã đăng xuất mọi thiết bị của ${target}`;
    case "admin_lock":
      return `Admin ${actor} đã khóa tài khoản ${target}`;
    case "admin_unlock":
      return `Admin ${actor} đã mở khóa tài khoản ${target}`;
    default:
      return null;
  }
}
