import { Injectable, Logger } from '@nestjs/common';
import { maskPhoneNumber, normalizeVietnamPhone } from '../auth/phone';

// Port of frontend/utils/telegram.ts and utils/notifications/approval-sms.ts.
// Both are disabled (skipped) unless configured: TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID, and
// APPROVAL_SMS_ENABLED=true + APPROVAL_SMS_ENDPOINT + APPROVAL_SMS_API_KEY. Local/test: skipped.

export type TelegramEvent = 'submitted' | 'approved' | 'rejected';

export interface TelegramPayload {
  event: TelegramEvent;
  requestId: string;
  personName: string;
  submitterName: string;
  changedFields: string[];
  relationshipDetails?: string[];
  adminLink: string;
  decisionNote?: string | null;
}

export interface SendResult {
  ok: boolean;
  skipped: boolean;
  error?: string;
}

const TELEGRAM_API_BASE = 'https://api.telegram.org';

const getBaseUrl = (): string => {
  const explicit = process.env.APP_BASE_URL || process.env.NEXT_PUBLIC_APP_BASE_URL || process.env.NEXT_PUBLIC_SITE_URL;
  if (explicit) return explicit.replace(/\/$/, '');
  return process.env.FRONTEND_ORIGIN?.replace(/\/$/, '') || 'http://localhost:3002';
};

export const getAdminLink = (requestId?: string): string => {
  const baseUrl = getBaseUrl();
  if (!requestId) return `${baseUrl}/dashboard/additional-data-requests`;
  return `${baseUrl}/dashboard/additional-data-requests?request=${encodeURIComponent(requestId)}`;
};

const eventLabel = (event: TelegramEvent): string => {
  if (event === 'submitted') return 'YÊU CẦU MỚI';
  if (event === 'approved') return 'YÊU CẦU ĐÃ PHÊ DUYỆT';
  return 'YÊU CẦU ĐÃ TỪ CHỐI';
};

export const buildTelegramText = (payload: TelegramPayload): string => {
  const lines = [
    `[${eventLabel(payload.event)}] Yêu cầu bổ sung dữ liệu`,
    `Mã yêu cầu: ${payload.requestId}`,
    `Thành viên: ${payload.personName}`,
    `Người gửi: ${payload.submitterName}`,
    `Các trường thay đổi: ${payload.changedFields.length > 0 ? payload.changedFields.join(', ') : 'Không có'}`,
  ];
  if (payload.relationshipDetails && payload.relationshipDetails.length > 0) {
    lines.push(`Thông tin quan hệ gia phả: ${payload.relationshipDetails.join(' | ')}`);
  }
  if (payload.decisionNote && payload.decisionNote.trim().length > 0) {
    lines.push(`Ghi chú xử lý: ${payload.decisionNote.trim()}`);
  }
  lines.push(`Link quản trị: ${payload.adminLink}`);
  return lines.join('\n');
};

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger('notifications');

  async sendTelegram(payload: TelegramPayload): Promise<SendResult> {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID;
    if (!token || !chatId) {
      return {
        ok: false,
        skipped: true,
        error: 'Telegram chưa được cấu hình. Hãy thiết lập TELEGRAM_BOT_TOKEN và TELEGRAM_CHAT_ID.',
      };
    }

    try {
      const response = await fetch(`${TELEGRAM_API_BASE}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: buildTelegramText(payload), disable_web_page_preview: true }),
      });
      if (!response.ok) {
        const body = await response.text();
        let friendly = `Gọi Telegram API thất bại: HTTP ${response.status} ${body}`;
        try {
          const desc = ((JSON.parse(body) as { description?: string }).description || '').toLowerCase();
          if (desc.includes('chat not found')) {
            friendly =
              'Không tìm thấy chat Telegram. Hãy kiểm tra TELEGRAM_CHAT_ID và đảm bảo bot đã được thêm vào chat nhận.';
          } else if (desc.includes('bot was blocked by the user')) {
            friendly = 'Bot Telegram đang bị chặn bởi người dùng/nhóm đích. Hãy bỏ chặn bot rồi thử lại.';
          }
        } catch {
          // keep the default message
        }
        return { ok: false, skipped: false, error: friendly };
      }
      return { ok: true, skipped: false };
    } catch (error) {
      return { ok: false, skipped: false, error: error instanceof Error ? error.message : 'Lỗi Telegram không xác định' };
    }
  }

  async sendApprovalSms(a: { phoneNumber: string; message: string; traceId?: string }): Promise<SendResult> {
    const endpoint = process.env.APPROVAL_SMS_ENDPOINT;
    const apiKey = process.env.APPROVAL_SMS_API_KEY;
    if (process.env.APPROVAL_SMS_ENABLED !== 'true' || !endpoint || !apiKey) {
      return {
        ok: false,
        skipped: true,
        error: 'SMS phê duyệt chưa được cấu hình. Hãy thiết lập APPROVAL_SMS_ENDPOINT và APPROVAL_SMS_API_KEY.',
      };
    }
    const authHeader = process.env.APPROVAL_SMS_AUTH_HEADER || 'X-API-Key';
    const phoneField = process.env.APPROVAL_SMS_PHONE_FIELD || 'phone';
    const messageField = process.env.APPROVAL_SMS_MESSAGE_FIELD || 'message';
    const domestic = process.env.APPROVAL_SMS_PHONE_FORMAT === 'domestic';

    try {
      const normalized = normalizeVietnamPhone(a.phoneNumber);
      const recipient = domestic ? normalized.replace(/^\+84/, '0') : normalized;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [authHeader]: apiKey },
        body: JSON.stringify({ [phoneField]: recipient, [messageField]: a.message, traceId: a.traceId }),
      });
      if (!response.ok) {
        this.logger.error(
          JSON.stringify({ event: 'approval_sms.failed', traceId: a.traceId, maskedPhone: maskPhoneNumber(normalized), httpStatus: response.status }),
        );
        return { ok: false, skipped: false, error: `Gửi SMS phê duyệt thất bại: HTTP ${response.status}.` };
      }
      return { ok: true, skipped: false };
    } catch (error) {
      this.logger.error(
        JSON.stringify({ event: 'approval_sms.error', traceId: a.traceId, maskedPhone: maskPhoneNumber(a.phoneNumber) }),
      );
      return {
        ok: false,
        skipped: false,
        error: error instanceof Error ? `Gửi SMS phê duyệt thất bại: ${error.message}` : 'Gửi SMS phê duyệt thất bại.',
      };
    }
  }
}
